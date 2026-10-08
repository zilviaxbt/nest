import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type {
  CandleBucketDelta,
  PairHourlyDelta,
  TokenListingRebuildParams,
  TokenListingRow,
} from "../../interfaces";
import { makeEnv } from "../../test/kit";
import type { PgExecutor } from "../PgDatabase";
import type { Swap } from "../../types";
import { LISTING_LIQUIDITY_USD_PG, LISTING_RATE_CTE_PG } from "./listingRebuildSql";
import {
  createPgDexRepositories,
  migrateDexMetaToPg,
  DEX_META_MIGRATED_KEY,
  LEADERBOARD_STAMP_TRUST_SEC,
  LIST_BY_QUOTE_LIMIT,
  META_TRADER_LEADERBOARD_COMPUTED_TS,
} from "./PgDexRepositories";

/**
 * Characterization of the batched Postgres write paths. No Postgres runs here:
 * a fake executor captures every statement, and the assertions pin the two
 * things the batching must not break —
 *
 *   1. one multi-row statement per call, not one per row (each row used to be
 *      its own round trip, the dominant serial cost behind the live-tail lag);
 *   2. rows are unique by conflict key before they reach the statement, because
 *      ON CONFLICT DO UPDATE rejects a statement that hits the same key twice.
 *
 * The conflict clauses are asserted as text where the semantic is invisible
 * otherwise: candle open/close (and hourly price_open/price_close) must be
 * CHAIN-POSITION GUARDED in the DO UPDATE list — open replaced only by a
 * chain-earlier position, close only by a chain-later one — so an out-of-order
 * batch (GapReplayer, backward backfill) can never overwrite the true values.
 */

function fakeRepos() {
  const statements: Array<{ text: string; params: unknown[] }> = [];
  const exec: PgExecutor = {
    query: async (text: string, params?: readonly unknown[]) => {
      statements.push({ text, params: [...(params ?? [])] });
      return { rows: [], rowCount: 0 };
    },
  };
  const pg = {
    exec,
    withTransaction: (fn: (e: PgExecutor) => Promise<unknown>) => fn(exec),
  };
  // The in-memory SQLite database is the migration source / rollback target
  // only; every Pg statement (meta included, post-P1) lands in `statements`.
  const repos = createPgDexRepositories(pg as never, makeEnv().db);
  return { statements, repos };
}

/** The DO UPDATE tail of the single captured statement. */
function updateClause(statements: Array<{ text: string }>): string {
  expect(statements).toHaveLength(1);
  const parts = statements[0].text.split("DO UPDATE");
  expect(parts).toHaveLength(2);
  return parts[1];
}

interface TraderDelta {
  pair: string;
  trader: string;
  buyVolumeUsd: number;
  sellVolumeUsd: number;
  buyCount: number;
  sellCount: number;
  netNative: number;
  ts: number;
}
const delta = (over: Partial<TraderDelta>): TraderDelta => ({
  pair: "0xpair",
  trader: "0xt1",
  buyVolumeUsd: 0,
  sellVolumeUsd: 0,
  buyCount: 0,
  sellCount: 0,
  netNative: 0,
  ts: 100,
  ...over,
});

describe("PgTraderStatsRepository.applyMany", () => {
  it("merges duplicate (pair, trader) keys into one multi-row statement", async () => {
    const { statements, repos } = fakeRepos();
    await repos.traderStats.applyMany([
      delta({ trader: "0xT1", buyVolumeUsd: 10, buyCount: 1, netNative: 5, ts: 200 }),
      delta({ trader: "0xT2", sellVolumeUsd: 3, sellCount: 1, netNative: -1, ts: 150 }),
      delta({ trader: "0xT1", sellVolumeUsd: 7, sellCount: 1, netNative: -2, ts: 100 }),
    ]);

    expect(statements).toHaveLength(1);
    expect(statements[0].text).toContain("INSERT INTO pair_trader_stats");
    // Two unique keys x 9 columns — the duplicate T1 row folded away.
    expect(statements[0].params).toHaveLength(18);
    // Merged T1 tuple: sums, and first/last ts from min/max not arrival order.
    expect(statements[0].params.slice(0, 9)).toEqual([
      "0xpair",
      "0xt1",
      10,
      7,
      1,
      1,
      3,
      100,
      200,
    ]);
  });

  it("writes nothing for an empty batch", async () => {
    const { statements, repos } = fakeRepos();
    await repos.traderStats.applyMany([]);
    expect(statements).toHaveLength(0);
  });
});

describe("PgCandleRepository", () => {
  const bucket = (over: Partial<CandleBucketDelta>): CandleBucketDelta => ({
    pair: "0xPAIR",
    intervalSec: 60,
    time: 0,
    open: 1,
    high: 1,
    low: 1,
    close: 1,
    volume: 1,
    openBlock: 100,
    openLogIndex: 0,
    closeBlock: 100,
    closeLogIndex: 1,
    ...over,
  });

  it("touchMany sends one statement whose DO UPDATE guards open/close by chain position", async () => {
    const { statements, repos } = fakeRepos();
    await repos.candles.touchMany([
      bucket({ time: 0, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 }),
      bucket({ intervalSec: 300, time: 0 }),
    ]);

    const update = updateClause(statements);
    // open/close are NOT last-write-wins: each is replaced only when the
    // incoming chain position wins (earlier for open, later for close), with a
    // NULL recorded position claimable by the first position-carrying write.
    expect(update).toMatch(/open = CASE WHEN \(candles\.open_block IS NULL/);
    expect(update).toContain("EXCLUDED.open_block < candles.open_block");
    expect(update).toMatch(/close = CASE WHEN \(candles\.close_block IS NULL/);
    expect(update).toContain("EXCLUDED.close_block > candles.close_block");
    // A bare last-write-wins close assignment must never come back.
    expect(update).not.toMatch(/close = EXCLUDED\.close\b/);
    expect(update).toContain("volume = candles.volume + EXCLUDED.volume");
    // 2 tuples x 12 columns (OHLCV + 4 guard positions).
    expect(statements[0].params).toHaveLength(24);
    // Pair is lowercased on the way in; guards ride in the same tuple.
    expect(statements[0].params[0]).toBe("0xpair");
    expect(statements[0].params.slice(8, 12)).toEqual([100, 0, 100, 1]);
  });

  it("upsertMany dedupes by PK with the last row winning, as the old loop did", async () => {
    const { statements, repos } = fakeRepos();
    await repos.candles.upsertMany([
      bucket({ time: 0, close: 1 }),
      bucket({ time: 0, close: 2 }), // same PK — must supersede the row above
      bucket({ time: 60 }),
    ]);

    expect(statements).toHaveLength(1);
    expect(statements[0].params).toHaveLength(24);
    // Columns per tuple: pair, interval_sec, time, open, high, low, close,
    // volume, open_block, open_log_index, close_block, close_log_index.
    expect(statements[0].params[6]).toBe(2);
    // The rebuild REPLACES the guards along with the values they describe.
    const update = updateClause(statements);
    expect(update).toContain("open_block = EXCLUDED.open_block");
    expect(update).toContain("close_log_index = EXCLUDED.close_log_index");
  });

  it("upsertMany resets guards to NULL for rows carrying no positions", async () => {
    // A positionless seed (legacy caller) must write NULL = "unknown; first
    // position-carrying write claims it" — never leave stale guards implied.
    const { statements, repos } = fakeRepos();
    await repos.candles.upsertMany([
      { pair: "0xP", intervalSec: 60, time: 0, open: 1, high: 1, low: 1, close: 1, volume: 0 },
    ]);

    expect(statements).toHaveLength(1);
    expect(statements[0].params.slice(8, 12)).toEqual([null, null, null, null]);
  });
});

describe("PgPairHourlyRepository", () => {
  const hourly = (over: Partial<PairHourlyDelta>): PairHourlyDelta => ({
    pair: "0xPAIR",
    hour: 3600,
    volumeUsd: 10,
    volumeNative: 1,
    txCount: 1,
    priceOpen: 4,
    priceClose: 5,
    openBlock: 200,
    openLogIndex: 2,
    closeBlock: 201,
    closeLogIndex: 3,
    ...over,
  });

  it("touchMany advances tx_count by the folded swap count in one statement", async () => {
    const { statements, repos } = fakeRepos();
    await repos.pairHourly.touchMany([
      hourly({ txCount: 7, priceOpen: null, openBlock: null, openLogIndex: null }),
    ]);

    const update = updateClause(statements);
    expect(update).toContain("tx_count = LEAST(pair_hourly.tx_count + EXCLUDED.tx_count");
    // price_open/price_close are chain-position guarded (earlier claims open,
    // later claims close) and a positionless delta can claim neither side.
    expect(update).toMatch(/price_open = CASE WHEN \(EXCLUDED\.open_block IS NOT NULL/);
    expect(update).toContain("EXCLUDED.open_block < pair_hourly.open_block");
    expect(update).toMatch(/price_close = CASE WHEN \(EXCLUDED\.close_block IS NOT NULL/);
    expect(update).toContain("EXCLUDED.close_block > pair_hourly.close_block");
    expect(update).not.toMatch(/price_close = EXCLUDED\.price_close\b/);
    // Columns per tuple: pair, hour, volume_usd, volume_native, tx_count,
    // price_open, price_close, open_block, open_log_index, close_block,
    // close_log_index — null prices persist as 0 like the old touch, but with
    // NULL positions so they can never claim a guard slot.
    expect(statements[0].params).toEqual(["0xpair", 3600, 10, 1, 7, 0, 5, null, null, 201, 3]);
  });

  it("upsertMany dedupes by (pair, hour) with the last row winning", async () => {
    const { statements, repos } = fakeRepos();
    await repos.pairHourly.upsertMany([
      hourly({ hour: 0, txCount: 1 }),
      hourly({ hour: 0, txCount: 9 }), // same PK — must supersede the row above
      hourly({ hour: 3600 }),
    ]);

    expect(statements).toHaveLength(1);
    // 2 unique keys x 11 columns (7 stats + 4 guard positions).
    expect(statements[0].params).toHaveLength(22);
    expect(statements[0].params[4]).toBe(9);
    // The rebuild replaces the guards along with the prices they describe.
    const update = updateClause(statements);
    expect(update).toContain("open_block = EXCLUDED.open_block");
    expect(update).toContain("close_log_index = EXCLUDED.close_log_index");
  });
});

/** A minimal Swap for the insertMany statement-shape checks. */
function swapRow(id: string): Swap {
  const [block, logIndex] = id.split("-").map(Number);
  return {
    id,
    pair: "0xPOOL",
    block,
    ts: 1,
    txHash: "0xtx",
    logIndex,
    sender: "0xs",
    recipient: "0xr",
    amount0In: "1",
    amount1In: "0",
    amount0Out: "0",
    amount1Out: "2",
    price: 1,
    priceUsd: 1,
    amountNative: 1,
    amountUsd: 1,
  };
}

describe("PgSwapRepository.insertMany", () => {
  it("asks Postgres to report the genuinely-inserted ids", async () => {
    const { statements, repos } = fakeRepos();
    await repos.swaps.insertMany([swapRow("1-0"), swapRow("1-1")]);

    expect(statements).toHaveLength(1);
    // DO NOTHING + RETURNING is the whole mechanism: conflicting (re-ingested)
    // rows are absent from RETURNING, so only new ids come back — the rollup
    // double-count guard SwapIndexer relies on.
    expect(statements[0].text).toContain("ON CONFLICT (id) DO NOTHING RETURNING id");
  });

  it("maps the RETURNING rows to the new-id report", async () => {
    // The pool dropped 1-0 as a conflict and returned only 1-1.
    const exec: PgExecutor = {
      query: async <T>() => ({ rows: [{ id: "1-1" }] as T[], rowCount: 1 }),
    };
    const pg = { exec, withTransaction: (fn: (e: PgExecutor) => Promise<unknown>) => fn(exec) };
    const repos = createPgDexRepositories(pg as never, makeEnv().db);

    expect(await repos.swaps.insertMany([swapRow("1-0"), swapRow("1-1")])).toEqual(["1-1"]);
  });
});

/** A repo set over an executor that returns canned rows (for read-path tests). */
function fakeReposWithRows(rows: unknown[]) {
  const statements: Array<{ text: string; params: unknown[] }> = [];
  const exec: PgExecutor = {
    query: async <T>(text: string, params?: readonly unknown[]) => {
      statements.push({ text, params: [...(params ?? [])] });
      return { rows: rows as T[], rowCount: rows.length };
    },
  };
  const pg = { exec, withTransaction: (fn: (e: PgExecutor) => Promise<unknown>) => fn(exec) };
  const repos = createPgDexRepositories(pg as never, makeEnv().db);
  return { statements, repos };
}

describe("PgPairRepository.getMany", () => {
  it("fetches a batch in one ANY($1) query with lowercased addresses", async () => {
    const { statements, repos } = fakeRepos();
    await repos.pairs.getMany(["0xAAA", "0xbbb"]);

    expect(statements).toHaveLength(1);
    expect(statements[0].text).toContain("WHERE address = ANY($1)");
    expect(statements[0].params).toEqual([["0xaaa", "0xbbb"]]);
  });

  it("skips the round trip entirely for an empty batch", async () => {
    const { statements, repos } = fakeRepos();
    expect((await repos.pairs.getMany([])).size).toBe(0);
    expect(statements).toHaveLength(0);
  });
});

describe("PgTokenRepository.listAfter", () => {
  it("is a keyset walk on the primary key, not a first_seen_block window", async () => {
    // TokenMetadataSweep reaches rows below every newest-row window only
    // because this read orders by address and resumes strictly after it.
    const { statements, repos } = fakeRepos();
    await repos.tokens.listAfter("0xABC", 500);

    expect(statements).toHaveLength(1);
    expect(statements[0].text).toContain("WHERE address > $1 ORDER BY address LIMIT $2");
    expect(statements[0].text).not.toContain("first_seen_block");
    expect(statements[0].params).toEqual(["0xabc", 500]);
  });
});

describe("PgPairRepository.listByQuote", () => {
  it("defaults to the shared cap, kept far above the pair population", async () => {
    const { statements, repos } = fakeRepos();
    await repos.pairs.listByQuote("0xWETH");

    expect(statements).toHaveLength(1);
    expect(statements[0].params).toEqual(["0xweth", LIST_BY_QUOTE_LIMIT]);
    // The cap is a memory guard only — the listing build must see EVERY pair
    // quoted in a listed asset. At its old 200k it sat BELOW the ~234k
    // WETH-quoted pairs (250k total, 2026-08), and the last_ts DESC ordering
    // silently dropped the dormant tail from every screener refresh. The
    // SQLite twin imports this same constant as its default, so the backends
    // cannot drift; this floor pins the headroom against pair growth.
    expect(LIST_BY_QUOTE_LIMIT).toBeGreaterThanOrEqual(500_000);
  });
});

describe("PgPairRepository.listRecentlyActive", () => {
  it("reads one version's pairs by newest activity under LIMIT, not by creation order", async () => {
    // V3StateRefresher's pool choice. Picking among the newest-created pairs
    // instead left every established V3 pool's balances frozen at discovery.
    const { statements, repos } = fakeRepos();
    await repos.pairs.listRecentlyActive("v3", 200);

    expect(statements).toHaveLength(1);
    expect(statements[0].text).toBe("SELECT * FROM pairs WHERE version = $1 ORDER BY last_ts DESC LIMIT $2");
    expect(statements[0].params).toEqual(["v3", 200]);
  });
});

describe("PgPairRepository.listDeepestByQuote", () => {
  it("ranks one version's pairs in the quote by that side's stored reserve, compared as a number", async () => {
    // V3StateRefresher's second pool choice. Reserves are decimal TEXT with no
    // leading zeros, so length first and then bytewise ("C") order is numeric
    // order, the same as the SQLite twin's, with no cast of 300k rows.
    const { statements, repos } = fakeRepos();
    await repos.pairs.listDeepestByQuote("v3", "0x0BD7D308F8E1639FAB988DF18A8011F41EACAD73", 100);

    expect(statements).toHaveLength(1);
    expect(statements[0].text.replace(/\s+/g, " ").trim()).toBe(
      "SELECT * FROM pairs WHERE version = $1 AND (token0 = $2 OR token1 = $2) " +
        "ORDER BY length(CASE WHEN token0 = $2 THEN reserve0 ELSE reserve1 END) DESC, " +
        '(CASE WHEN token0 = $2 THEN reserve0 ELSE reserve1 END) COLLATE "C" DESC LIMIT $3',
    );
    expect(statements[0].params).toEqual(["v3", "0x0bd7d308f8e1639fab988df18a8011f41eacad73", 100]);
  });
});

describe("PgSwapArchiveRepository.keysInBlockRange", () => {
  it("reads only (block, log_index) over one inclusive block window (idx_swap_archive_block_logi)", async () => {
    const { statements, repos } = fakeReposWithRows([
      { block: "5", log_index: 1 },
      { block: "6", log_index: 0 },
    ]);
    expect(await repos.swapArchive.keysInBlockRange(5, 9)).toEqual(["5-1", "6-0"]);
    expect(statements).toHaveLength(1);
    expect(statements[0].text).toContain("SELECT block, log_index FROM swap_archive WHERE block >= $1 AND block <= $2");
    expect(statements[0].params).toEqual([5, 9]);
  });

  it("bounds the pair-filtered read by ts too, so idx_swap_archive_pair_ts serves it as a range", async () => {
    const { statements, repos } = fakeRepos();
    await repos.swapArchive.keysInBlockRange(5, 9, { pairs: ["0xAA"], fromTs: 100, toTs: 200 });
    expect(statements).toHaveLength(1);
    expect(statements[0].text).toContain(
      "pair = ANY($3::text[]) AND ts >= $4 AND ts <= $5 AND block >= $1 AND block <= $2",
    );
    expect(statements[0].params).toEqual([5, 9, ["0xaa"], 100, 200]);
  });

  it("skips the round trip for an empty pair filter", async () => {
    const { statements, repos } = fakeRepos();
    expect(await repos.swapArchive.keysInBlockRange(5, 9, { pairs: [], fromTs: 0, toTs: 1 })).toEqual([]);
    expect(statements).toHaveLength(0);
  });

  it("the two indexes these reads ride on stay defined (Postgres boot DDL and the SQLite mirror)", () => {
    // V4SwapReconciler issues one of these reads per sweep chunk, always on in
    // the indexer role. docs/runbooks/dead-indexes-2026-09-30.md was written
    // before that consumer and listed idx_swap_archive_pair_ts for DROP (step 1:
    // delete its schema-dex.sql line) and idx_swap_archive_block_logi as
    // droppable. Without pair_ts each pool-filtered refill chunk heap-scans its
    // whole block span; without block_logi each sweep chunk seq-scans the
    // archive (53 GB, 237M rows on the box). Keep both, or replace this read.
    const ddl = readFileSync(join(__dirname, "..", "..", "..", "db", "postgres", "schema-dex.sql"), "utf8");
    expect(ddl).toContain("CREATE INDEX IF NOT EXISTS idx_swap_archive_pair_ts ON swap_archive(pair, ts DESC);");
    expect(ddl).toContain("CREATE INDEX IF NOT EXISTS idx_swap_archive_block_logi ON swap_archive(block, log_index);");

    const sqlite = makeEnv().db.db;
    const columns = (index: string) =>
      (sqlite.prepare(`PRAGMA index_info('${index}')`).all() as Array<{ name: string }>).map((c) => c.name);
    expect(columns("idx_swap_archive_pair_ts")).toEqual(["pair", "ts"]);
    expect(columns("idx_swap_archive_block_logi")).toEqual(["block", "log_index"]);
  });
});

describe("PgSwapRepository.priceTrail", () => {
  it("reads two bounded pair+ts legs in one round trip and returns them ascending, with their chain positions", async () => {
    const { statements, repos } = fakeReposWithRows([
      { ts: "95", price: "0.0005", block: "12", log_index: 3, leg: 0 },
      { ts: "90", price: "0.0004", block: "11", log_index: 0, leg: 0 },
      { ts: "100", price: "0.0006", block: "13", log_index: 1, leg: 1 },
    ]);
    const out = await repos.swaps.priceTrail(
      "0xREF",
      { lookbackFromTs: 50, fromTs: 100, toTs: 200 },
      { minNative: 0.01, before: 5, limit: 1000 },
    );
    expect(out).toEqual([
      { ts: 90, price: 0.0004, block: 11, logIndex: 0 },
      { ts: 95, price: 0.0005, block: 12, logIndex: 3 },
      { ts: 100, price: 0.0006, block: 13, logIndex: 1 },
    ]);
    expect(statements).toHaveLength(1);
    const sql = statements[0].text;
    expect(sql).toContain("SELECT ts, price, block, log_index, 0 AS leg FROM swaps");
    expect(sql).toContain("SELECT ts, price, block, log_index, 1 AS leg FROM swaps");
    expect(sql).toContain("pair = $1 AND ts >= $2 AND ts < $3 AND price > 0 AND amount_native >= $5");
    expect(sql).toContain("ORDER BY ts DESC, block DESC, log_index DESC LIMIT $6");
    expect(sql).toContain("pair = $1 AND ts >= $3 AND ts <= $4 AND price > 0 AND amount_native >= $5");
    expect(sql).toContain("ORDER BY ts ASC, block ASC, log_index ASC LIMIT $7");
    expect(statements[0].params).toEqual(["0xref", 50, 100, 200, 0.01, 5, 1000]);
  });
});

describe("PgLaunchRepository.listByBlockRange", () => {
  it("reads one inclusive block window in chain order (idx_launches_block)", async () => {
    // The alerts evaluator's launch-stream window read — same contract the
    // SQLite dialect pins with real rows in SqliteDexAdapter.test.ts.
    const { statements, repos } = fakeRepos();
    await repos.launches.listByBlockRange(101, 400);

    expect(statements).toHaveLength(1);
    expect(statements[0].text).toContain("WHERE block >= $1 AND block <= $2");
    expect(statements[0].text).toContain("ORDER BY block ASC");
    expect(statements[0].params).toEqual([101, 400]);
  });
});

describe("PgCandleRepository.listRecent", () => {
  it("reads newest-first under LIMIT and returns the series ascending", async () => {
    // The point of the method: `list(pair, interval, 0, now)` + a head slice
    // keeps the OLDEST buckets, freezing any series past the slice size.
    const { statements, repos } = fakeReposWithRows([
      { time: 300, open: 1, high: 1, low: 1, close: 3, volume: 0 },
      { time: 240, open: 1, high: 1, low: 1, close: 2, volume: 0 },
      { time: 180, open: 1, high: 1, low: 1, close: 1, volume: 0 },
    ]);

    const rows = await repos.candles.listRecent("0xPAIR", 60, 3);

    expect(statements).toHaveLength(1);
    expect(statements[0].text).toContain("ORDER BY time DESC LIMIT $3");
    expect(statements[0].params).toEqual(["0xpair", 60, 3]);
    // Ascending on the way out — chart consumers expect time-sorted series.
    expect(rows.map((r) => r.time)).toEqual([180, 240, 300]);
  });
});

describe("PgCandleRepository.pruneOlderThanChunk", () => {
  it("bounds each delete via a ctid subselect filtered to the given intervals", async () => {
    const { statements, repos } = fakeRepos();
    await repos.candles.pruneOlderThanChunk(1_000, 20_000, [60, 300, 900]);

    expect(statements).toHaveLength(1);
    expect(statements[0].text).toContain("DELETE FROM candles WHERE ctid IN");
    expect(statements[0].text).toContain("interval_sec = ANY($2)");
    expect(statements[0].text).toContain("LIMIT $3");
    expect(statements[0].params).toEqual([1_000, [60, 300, 900], 20_000]);
  });

  it("prunes every interval when none are given, still ctid-bounded", async () => {
    const { statements, repos } = fakeRepos();
    await repos.candles.pruneOlderThanChunk(1_000, 500);

    expect(statements).toHaveLength(1);
    expect(statements[0].text).toContain("DELETE FROM candles WHERE ctid IN");
    expect(statements[0].params).toEqual([1_000, 500]);
  });
});

describe("PgPairHourlyRepository.rolling24h", () => {
  it("folds volume and first-open/last-close into ONE row per pair, one statement", async () => {
    // The old shape ran a second query that shipped EVERY pair_hourly row in
    // the window to JS just to take each pair's first/last price.
    const { statements, repos } = fakeReposWithRows([
      { pair: "0xp", volumeUsd: "10", volumeNative: "1", txCount: "5", priceOpen: 2, priceClose: 3 },
    ]);

    const map = await repos.pairHourly.rolling24h(86_400);

    expect(statements).toHaveLength(1);
    expect(statements[0].text).toContain("GROUP BY pair");
    expect(statements[0].text).toContain("(ARRAY_AGG(price_open ORDER BY hour ASC))[1]");
    expect(statements[0].text).toContain("(ARRAY_AGG(price_close ORDER BY hour DESC))[1]");
    expect(statements[0].params).toEqual([86_400]);
    expect(map.get("0xp")).toEqual({
      pair: "0xp",
      volumeUsd: 10,
      volumeNative: 1,
      txCount: 5,
      priceOpen: 2,
      priceClose: 3,
    });
  });

  it("rolling24hForPairs adds the lowercased pair filter to the same statement", async () => {
    const { statements, repos } = fakeRepos();
    await repos.pairHourly.rolling24hForPairs(7_200, ["0xA"]);

    expect(statements).toHaveLength(1);
    expect(statements[0].text).toContain("pair = ANY($2)");
    expect(statements[0].params).toEqual([7_200, ["0xa"]]);
  });
});

describe("PgPairHourlyRepository pair_stats_24h snapshot", () => {
  it("materialized24h reads without re-running CREATE TABLE DDL", async () => {
    const { statements, repos } = fakeRepos();
    await repos.pairHourly.materialized24h();

    // The screener polls this constantly; schema-dex.sql owns the table, so
    // the read path must be exactly one SELECT.
    expect(statements).toHaveLength(1);
    expect(statements[0].text).not.toContain("CREATE TABLE");
    expect(statements[0].text).toContain("FROM pair_stats_24h");
  });

  it("replaceMaterialized24h guards a fresh DB on the FIRST refresh only, then stays pure DML", async () => {
    const { statements, repos } = fakeRepos();
    const stat = { pair: "0xP", volumeUsd: 1, volumeNative: 1, txCount: 1, priceOpen: 1, priceClose: 1 };
    await repos.pairHourly.replaceMaterialized24h([stat]);

    // First refresh may still create the table (the writer can race a fresh
    // DB whose schema apply hasn't finished)…
    expect(statements.some((s) => s.text.includes("CREATE TABLE IF NOT EXISTS pair_stats_24h"))).toBe(true);
    // …but the refresh body is an in-place upsert + stale-key sweep — the
    // DELETE-all + reinsert (full-table dead-tuple churn every ~30s) is gone.
    const upsert = statements.find((s) => s.text.includes("INSERT INTO pair_stats_24h"));
    expect(upsert?.text).toContain("ON CONFLICT (pair) DO UPDATE");
    const sweep = statements.find((s) => s.text.includes("DELETE FROM pair_stats_24h"));
    expect(sweep?.text).toContain("WHERE NOT (pair = ANY($1))");
    expect(sweep?.params).toEqual([["0xp"]]);

    statements.length = 0;
    await repos.pairHourly.replaceMaterialized24h([stat]);
    // Steady state (this runs ~2,880×/day): zero DDL of any kind.
    expect(statements.length).toBeGreaterThan(0);
    for (const s of statements) expect(s.text).not.toMatch(/CREATE|DROP|ALTER|TRUNCATE/);
  });

  it("replaceMaterialized24h writes nothing for a row whose data did not change (updated_at excluded)", async () => {
    const { statements, repos } = fakeRepos();
    const stat = { pair: "0xP", volumeUsd: 1, volumeNative: 1, txCount: 1, priceOpen: 1, priceClose: 1 };
    await repos.pairHourly.replaceMaterialized24h([stat]);

    // Every refresh restamps updated_at, so without this guard the DO UPDATE
    // rewrote the full ~7.8k-row snapshot each 30s cycle just to bump the
    // stamp. The guard must compare every data column — and NEVER updated_at,
    // or the stamp alone forces the very write it exists to prevent.
    const upsert = statements.find((s) => s.text.includes("INSERT INTO pair_stats_24h"));
    const parts = (upsert?.text ?? "").split("WHERE");
    expect(parts).toHaveLength(2);
    expect(parts[1]).toContain("IS DISTINCT FROM");
    for (const col of ["volume_usd", "volume_native", "tx_count", "price_open", "price_close"]) {
      expect(parts[1]).toContain(`pair_stats_24h.${col}`);
      expect(parts[1]).toContain(`EXCLUDED.${col}`);
    }
    expect(parts[1]).not.toContain("updated_at");
  });

  it("replaceMaterialized24h clears the snapshot with plain DML when the fresh set is empty", async () => {
    const { statements, repos } = fakeRepos();
    await repos.pairHourly.replaceMaterialized24h([]);

    expect(statements.some((s) => s.text.trim().startsWith("DELETE FROM pair_stats_24h"))).toBe(true);
    expect(statements.some((s) => s.text.includes("INSERT INTO pair_stats_24h"))).toBe(false);
    for (const s of statements) expect(s.text).not.toMatch(/DROP TABLE|ALTER TABLE|TRUNCATE/);
  });
});

describe("PgTokenListingRepository.replaceAll", () => {
  const listing = (over: Partial<TokenListingRow> = {}): TokenListingRow => ({
    address: "0xAAA",
    primaryPool: "0xPOOL",
    volume24hUsd: 10,
    volume24hNative: 1,
    txns24h: 5,
    priceChange24h: 0.25,
    liquidityUsd: 100,
    liquidityNative: 0.04,
    pairCount: 2,
    lastTs: 50,
    updatedAt: 60,
    ...over,
  });

  it("refreshes in place — upsert then stale-key sweep, never DROP/rename", async () => {
    const { statements, repos } = fakeRepos();
    await repos.tokenListings.replaceAll([listing(), listing({ address: "0xBBB" })]);

    // The retired shape DROP/CREATE/renamed the table (+ 2× CREATE INDEX) on
    // every ~30s refresh — an AccessExclusive DDL cycle on the screener's
    // hottest read table, ~2,880×/day. It must never come back.
    for (const s of statements) expect(s.text).not.toMatch(/DROP TABLE|ALTER TABLE|TRUNCATE/);

    const upsertIdx = statements.findIndex((s) => s.text.includes("INSERT INTO token_listings"));
    const sweepIdx = statements.findIndex((s) => s.text.includes("DELETE FROM token_listings"));
    expect(upsertIdx).toBeGreaterThanOrEqual(0);
    expect(statements[upsertIdx].text).toContain("ON CONFLICT (address) DO UPDATE");
    // The sweep deletes only keys absent from the fresh set — shipped as ONE
    // array parameter — and runs after the upsert in the same transaction, so
    // a row is never missing from both the old and new snapshot.
    expect(sweepIdx).toBeGreaterThan(upsertIdx);
    expect(statements[sweepIdx].text).toContain("WHERE NOT (address = ANY($1))");
    expect(statements[sweepIdx].params).toEqual([["0xaaa", "0xbbb"]]);
  });

  it("issues zero DDL in steady state — the fresh-DB guard runs once per process", async () => {
    const { statements, repos } = fakeRepos();
    await repos.tokenListings.replaceAll([listing()]);
    // The first refresh may still guard a fresh DB whose schema apply hasn't
    // landed (same rationale as pair_stats_24h)…
    expect(
      statements.some((s) => s.text.includes("CREATE TABLE IF NOT EXISTS token_listings")),
    ).toBe(true);

    statements.length = 0;
    await repos.tokenListings.replaceAll([listing()]);
    // …every refresh after it is pure DML.
    expect(statements.length).toBeGreaterThan(0);
    for (const s of statements) expect(s.text).not.toMatch(/CREATE|DROP|ALTER|TRUNCATE/);
  });

  it("writes nothing for a row whose data did not change (updated_at excluded from the guard)", async () => {
    const { statements, repos } = fakeRepos();
    await repos.tokenListings.replaceAll([listing()]);

    // The service stamps updatedAt=now on every row every ~30s cycle, so
    // without this guard the DO UPDATE turned over all ~102k rows per refresh
    // (measured: 108.2M row updates on 101,793 live rows, autovacuum ~every
    // minute on a ~100-IOPS disk). The guard must compare every data column —
    // and NEVER updated_at, or the stamp alone forces the very write it
    // exists to prevent. updated_at thereby means "last change".
    const upsert = statements.find((s) => s.text.includes("INSERT INTO token_listings"));
    const parts = (upsert?.text ?? "").split("WHERE");
    expect(parts).toHaveLength(2);
    expect(parts[1]).toContain("IS DISTINCT FROM");
    const dataColumns = [
      "primary_pool",
      "volume_24h_usd",
      "volume_24h_native",
      "txns_24h",
      "price_change_24h",
      "liquidity_native",
      "pair_count",
      "last_ts",
    ];
    for (const col of dataColumns) {
      expect(parts[1]).toContain(`token_listings.${col}`);
      expect(parts[1]).toContain(`EXCLUDED.${col}`);
    }
    expect(parts[1]).not.toContain("updated_at");
    // Liquidity compares in NATIVE units (2026-10-06): liquidity_usd is native
    // × the writing rebuild's rate, so comparing it rewrote every row on every
    // ETH/USD tick. It counts only for rows that carry no native value.
    expect(parts[1]).toContain("CASE WHEN token_listings.liquidity_native IS NULL THEN token_listings.liquidity_usd END");
    expect(parts[1]).toContain("CASE WHEN EXCLUDED.liquidity_native IS NULL THEN EXCLUDED.liquidity_usd END");
    expect(parts[1].match(/\.liquidity_usd/g)).toHaveLength(2);
  });

  it("records the rate it was handed in the same transaction — and none without one", async () => {
    const inTx: Array<{ text: string; params: unknown[] }> = [];
    let transactions = 0;
    const pg = {
      exec: { query: async () => ({ rows: [], rowCount: 0 }) },
      withTransaction: async (fn: (e: PgExecutor) => Promise<unknown>) => {
        transactions++;
        return fn({
          query: async <T>(text: string, p?: readonly unknown[]) => {
            inTx.push({ text, params: [...(p ?? [])] });
            return { rows: [] as T[], rowCount: 0 };
          },
        });
      },
    };
    const repos = createPgDexRepositories(pg as never, makeEnv().db);

    await repos.tokenListings.replaceAll(
      [listing({ updatedAt: 60 }), listing({ address: "0xBBB", updatedAt: 75 })],
      2500,
    );
    // One transaction carries the rows AND the rate they were valued at, so a
    // reader (one statement, one snapshot) sees both or neither.
    expect(transactions).toBe(1);
    const rate = inTx.filter((s) => s.text.includes("INSERT INTO dex_meta"));
    expect(rate).toHaveLength(1);
    expect(rate[0].text).toContain("'listings:eth_usd'");
    // Stamped with the now its rows carry (their newest updated_at), so every
    // row written here reads native × this rate (updated_at <= stamp).
    expect(rate[0].params).toEqual([2500, 75]);
    expect(inTx.some((s) => s.text.includes("INSERT INTO token_listings"))).toBe(true);

    inTx.length = 0;
    await repos.tokenListings.replaceAll([listing()]);
    expect(inTx.some((s) => s.text.includes("dex_meta"))).toBe(false);
    // Nothing to value in an empty write: no stamp either.
    inTx.length = 0;
    await repos.tokenListings.replaceAll([], 2500);
    expect(inTx.some((s) => s.text.includes("dex_meta"))).toBe(false);
  });

  it("dedupes by lowercased address with the last row winning", async () => {
    const { statements, repos } = fakeRepos();
    await repos.tokenListings.replaceAll([
      listing({ address: "0xAAA", txns24h: 1 }),
      listing({ address: "0xaaa", txns24h: 9 }),
    ]);

    const upsert = statements.find((s) => s.text.includes("INSERT INTO token_listings"));
    // One tuple × 11 columns — the duplicate key folded away, last row
    // winning (ON CONFLICT DO UPDATE rejects touching the same row twice).
    expect(upsert?.params).toHaveLength(11);
    expect(upsert?.params[4]).toBe(9);
  });

  it("clears the table with plain DML when the fresh set is empty", async () => {
    const { statements, repos } = fakeRepos();
    await repos.tokenListings.replaceAll([]);

    expect(statements.some((s) => s.text.includes("DELETE FROM token_listings"))).toBe(true);
    expect(statements.some((s) => s.text.includes("INSERT INTO token_listings"))).toBe(false);
    for (const s of statements) expect(s.text).not.toMatch(/DROP TABLE|ALTER TABLE|TRUNCATE/);
  });

  it("rides ONE transaction, with no statement escaping to the autocommit pool", async () => {
    // Reader atomicity hangs on this: under READ COMMITTED a concurrent
    // screener SELECT keeps the pre-refresh snapshot until COMMIT, so the
    // upsert and the stale sweep must land together or not at all. A single
    // statement leaking to the pool executor would break that.
    const inTx: string[] = [];
    const onPool: string[] = [];
    const mkExec = (sink: string[]): PgExecutor => ({
      query: async <T>(text: string) => {
        sink.push(text);
        return { rows: [] as T[], rowCount: 0 };
      },
    });
    let transactions = 0;
    const pg = {
      exec: mkExec(onPool),
      withTransaction: async (fn: (e: PgExecutor) => Promise<unknown>) => {
        transactions++;
        return fn(mkExec(inTx));
      },
    };
    const repos = createPgDexRepositories(pg as never, makeEnv().db);

    await repos.tokenListings.replaceAll([listing(), listing({ address: "0xBBB" })]);

    expect(transactions).toBe(1);
    expect(onPool).toHaveLength(0);
    // Ensure-guard + upsert + sweep all rode the one transaction.
    expect(inTx.some((t) => t.includes("INSERT INTO token_listings"))).toBe(true);
    expect(inTx.some((t) => t.includes("DELETE FROM token_listings"))).toBe(true);
  });
});

describe("PgTokenListingRepository.rebuild (SQL-side listing fold)", () => {
  const params = (over: Partial<TokenListingRebuildParams> = {}): TokenListingRebuildParams => ({
    wrappedNative: "0xWETH",
    listedQuotes: ["0xWETH"],
    excludeStableBases: true,
    stableAddresses: ["0xDAI"],
    stableSymbols: ["usdc", "USDT"],
    ethUsd: 2500,
    minLiquidityUsd: 50,
    wethDecimals: 18,
    now: 1_700_000_000,
    ...over,
  });

  /** The one big statement of a rebuild call (after the SET LOCALs). */
  const rebuildStatement = (statements: Array<{ text: string; params: unknown[] }>) => {
    const big = statements.filter((s) => s.text.includes("INSERT INTO token_listings"));
    expect(big).toHaveLength(1);
    return big[0];
  };

  it("runs ensure once, then SET LOCAL timeout + work_mem, then exactly ONE statement, all in one transaction", async () => {
    const inTx: Array<{ text: string; params: unknown[] }> = [];
    const onPool: string[] = [];
    let transactions = 0;
    const pg = {
      exec: {
        query: async <T>(text: string) => {
          onPool.push(text);
          return { rows: [] as T[], rowCount: 0 };
        },
      },
      withTransaction: async (fn: (e: PgExecutor) => Promise<unknown>) => {
        transactions++;
        return fn({
          query: async <T>(text: string, p?: readonly unknown[]) => {
            inTx.push({ text, params: [...(p ?? [])] });
            return { rows: [] as T[], rowCount: 0 };
          },
        });
      },
    };
    const repos = createPgDexRepositories(pg as never, makeEnv().db);

    await repos.tokenListings.rebuild(params());
    expect(transactions).toBe(1);
    expect(onPool).toHaveLength(0);
    // First call: the fresh-DB guard (CREATE TABLE/INDEX IF NOT EXISTS)…
    expect(inTx.some((s) => s.text.includes("CREATE TABLE IF NOT EXISTS token_listings"))).toBe(true);
    const dml = inTx.filter((s) => !/CREATE (TABLE|INDEX) IF NOT EXISTS/.test(s.text));
    // …then the two transaction-scoped settings (SET LOCAL — a bare SET would
    // leak onto the pooled connection and hit every later query on it)…
    expect(dml[0].text).toMatch(/^\s*SET LOCAL statement_timeout = 180000\s*$/);
    expect(dml[1].text).toMatch(/^\s*SET LOCAL work_mem = '128MB'\s*$/);
    for (const s of dml) expect(s.text).not.toMatch(/(^|\s)SET (?!LOCAL)/);
    // …then exactly one statement doing the whole fold + write.
    expect(dml).toHaveLength(3);
    expect(dml[2].text).toContain("INSERT INTO token_listings");

    inTx.length = 0;
    await repos.tokenListings.rebuild(params());
    // Second call: pure DML — no DDL of any kind (steady state runs every 5 min).
    expect(inTx.length).toBeGreaterThan(0);
    for (const s of inTx) expect(s.text).not.toMatch(/CREATE|DROP|ALTER|TRUNCATE/);
    expect(transactions).toBe(2);
  });

  it("pins the statement shape: guarded upsert, structurally guarded sweep, planner laws", async () => {
    const { statements, repos } = fakeRepos();
    await repos.tokenListings.rebuild(params());
    const { text } = rebuildStatement(statements);
    const code = text.replace(/--[^\n]*/g, "");

    expect(text).toContain("INSERT INTO token_listings");
    expect(text).toContain("ON CONFLICT (address) DO UPDATE");
    // The change guard is replaceAll's verbatim: every data column on both
    // sides, and NEVER updated_at (which would force the write every cycle).
    // (comment-stripped: the agg CTE's prose mentions the guard by name)
    const guard = code.split("IS DISTINCT FROM")[1].split("RETURNING")[0];
    const before = code.split("ON CONFLICT (address) DO UPDATE")[1].split("IS DISTINCT FROM")[0];
    const dataColumns = [
      "primary_pool",
      "volume_24h_usd",
      "volume_24h_native",
      "txns_24h",
      "price_change_24h",
      "liquidity_native",
      "pair_count",
      "last_ts",
    ];
    for (const col of dataColumns) {
      expect(before.split("WHERE")[1]).toContain(`token_listings.${col}`);
      expect(guard).toContain(`EXCLUDED.${col}`);
    }
    expect(before.split("WHERE")[1]).not.toContain("updated_at");
    expect(guard).not.toContain("updated_at");
    // Native-unit compare: liquidity_usd only inside the native-less CASE.
    expect(guard).toContain("CASE WHEN EXCLUDED.liquidity_native IS NULL THEN EXCLUDED.liquidity_usd END");
    expect(guard.match(/\.liquidity_usd/g)).toHaveLength(1);

    // Unchanged rows never reach ON CONFLICT (which locks before it guards):
    // the INSERT's SELECT anti-joins the live table on the guard's tuple.
    const select = code.split("ins AS (")[1].split("ON CONFLICT (address) DO UPDATE")[0];
    expect(select).toContain("WHERE NOT EXISTS (");
    expect(select).toContain("SELECT 1 FROM token_listings tl");
    expect(select).toContain("tl.address = f.address");
    expect(select).toContain("IS NOT DISTINCT FROM");
    for (const col of dataColumns) {
      expect(select).toContain(`tl.${col}`);
      expect(select).toContain(`f.${col}`);
    }
    // The rate the rows were valued at commits in the same statement.
    expect(code).toContain("INSERT INTO dex_meta (key, value)");
    expect(code).toContain("'listings:eth_usd', $7::float8::text");

    // Guard #2 inside the statement: the sweep is gated on fresh rows existing
    // or the market being genuinely empty, and deletes only departed keys.
    expect(text).toContain("DELETE FROM token_listings");
    expect(text).toContain("NOT EXISTS (SELECT 1 FROM fresh");
    expect(text).toContain("has_candidates");
    expect(code).toContain("EXISTS (SELECT 1 FROM fresh) OR NOT (SELECT has_candidates FROM market)");

    // Primary pool + ordered sums: the JS strict '>' over last_ts DESC.
    expect(text).toContain(
      "row_number() OVER (PARTITION BY k.base ORDER BY k.liq DESC, k.last_ts DESC, k.address)",
    );
    expect(text).toContain("ORDER BY r.last_ts DESC, r.address");
    // Exact conversion path: digit check without a regex, lpad only on the
    // short branch, optimizer fence, materialized fresh set, indexed symbol shape.
    expect(text).toContain("translate(c.weth_raw, '0123456789', '')");
    expect(text).toContain("OFFSET 0");
    expect(text).toContain("MATERIALIZED");
    expect(text).toContain("upper(left(t.symbol, 32)) = ANY($6::text[])");
    expect(text).not.toContain("lpad(c.weth_raw, $9::int + 1");

    // Planner laws: no cap, no lower() on join/group keys, no DDL, and the
    // pairs filter stays on plain columns (a CASE qual gets 0.5% selectivity).
    expect(text).not.toMatch(/\bLIMIT\b/);
    expect(text).not.toContain("lower(");
    expect(text).not.toMatch(/DROP|ALTER|TRUNCATE/);
    const pairsWhere = code.split("FROM pairs p")[1].split(") c")[0].split("WHERE")[1];
    expect(pairsWhere).not.toContain("CASE");
    expect(code).toContain("GROUP BY r.base");
  });

  it("binds $1..$11 in order — lowercased addresses, uppercased symbols, sanitized decimals", async () => {
    const { statements, repos } = fakeRepos();
    await repos.tokenListings.rebuild(params());
    expect(rebuildStatement(statements).params).toEqual([
      "0xweth",
      ["0xweth"],
      true,
      true,
      ["0xdai"],
      ["USDC", "USDT"],
      2500,
      50,
      18,
      15, // lengthPrefilterDigits(50, 2500, 18): t = 1e16 → floor(16) − 1
      1_700_000_000,
    ]);

    statements.length = 0;
    await repos.tokenListings.rebuild(
      params({ listedQuotes: ["0xUSDG"], excludeStableBases: false, ethUsd: null, wethDecimals: 81 }),
    );
    expect(rebuildStatement(statements).params).toEqual([
      "0xweth",
      ["0xusdg"],
      false, // WETH is not a listed quote → its F1 branch is off
      false,
      ["0xdai"],
      ["USDC", "USDT"],
      null, // no rate passes through as SQL NULL (floor 0 callers only)
      50,
      null, // decimals outside 0..80 → liquidity 0 everywhere, as rawToNumber throws→0
      0, // and the pre-filter switches off
      1_700_000_000,
    ]);
  });

  it("maps the statement's counts onto the result", async () => {
    const { repos } = fakeReposWithRows([{ rows: 3, had_candidates: true, changed: 2, deleted: 1 }]);
    expect(await repos.tokenListings.rebuild(params())).toEqual({
      rows: 3,
      hadCandidates: true,
      changed: 2,
      deleted: 1,
    });
  });

  it("computeRows is one SELECT-only statement on the pool executor with the row aliases", async () => {
    const { statements, repos } = fakeRepos();
    await repos.tokenListings.computeRows(params());
    expect(statements).toHaveLength(1);
    const { text, params: p } = statements[0];
    expect(text.trimStart().startsWith("WITH")).toBe(true);
    expect(text).not.toContain("INSERT");
    expect(text).not.toContain("DELETE");
    for (const alias of ["primaryPool", "volume24hUsd", "volume24hNative", "txns24h",
      "priceChange24h", "liquidityUsd", "pairCount", "lastTs", "updatedAt"]) {
      expect(text).toContain(`AS "${alias}"`);
    }
    expect(p).toHaveLength(11);
  });

  it("propagates a failing statement and leaves the ensure flag unset", async () => {
    let calls = 0;
    const exec: PgExecutor = {
      query: async <T>(text: string) => {
        calls++;
        if (text.includes("INSERT INTO token_listings")) throw new Error("boom");
        return { rows: [] as T[], rowCount: 0 };
      },
    };
    const pg = { exec, withTransaction: (fn: (e: PgExecutor) => Promise<unknown>) => fn(exec) };
    const repos = createPgDexRepositories(pg as never, makeEnv().db);
    await expect(repos.tokenListings.rebuild(params())).rejects.toThrow("boom");
    const firstCalls = calls;
    // A rolled-back ensure must retry: the second call runs the DDL again.
    await expect(repos.tokenListings.rebuild(params())).rejects.toThrow("boom");
    expect(calls).toBe(firstCalls * 2);
  });
});

describe("PgSwapRepository.pairWindowStats price seeks", () => {
  it("reads open/close from the native price column only — no USD/native COALESCE", async () => {
    const { statements, repos } = fakeRepos();
    await repos.swaps.pairWindowStats("0xPAIR", [10, 20, 30, 40], true);

    // 4 windows × (first, last). Each seek must stay single-unit: the two
    // results are divided into ONE priceChange ratio, so a COALESCE that can
    // hand back a USD open against a native-ratio close poisons the number
    // (the same unit-mixing family the candle fallback fix removed).
    const seeks = statements.filter((s) => s.text.includes("LIMIT 1"));
    expect(seeks).toHaveLength(8);
    for (const s of seeks) {
      expect(s.text).toContain("SELECT price AS px");
      expect(s.text).toContain("price > 0");
      expect(s.text).not.toContain("COALESCE(price_usd, price)");
    }
  });
});

describe("PgTokenListingRepository.getMany", () => {
  it("fetches listing rows in one ANY($1) query with lowercased addresses", async () => {
    const { statements, repos } = fakeRepos();
    await repos.tokenListings.getMany(["0xAAA"]);

    expect(statements).toHaveLength(1);
    expect(statements[0].text).toContain("FROM token_listings WHERE address = ANY($1)");
    expect(statements[0].params).toEqual([["0xaaa"]]);
  });

  it("skips the round trip entirely for an empty batch", async () => {
    const { statements, repos } = fakeRepos();
    expect((await repos.tokenListings.getMany([])).size).toBe(0);
    expect(statements).toHaveLength(0);
  });
});

describe("PgTokenListingRepository readers: USD liquidity at read time (2026-10-06)", () => {
  it("list and getMany convert liquidity_native at the recorded rate in the SAME statement", async () => {
    const { statements, repos } = fakeRepos();
    await repos.tokenListings.list(10, "volume");
    await repos.tokenListings.getMany(["0xAAA"]);
    expect(statements).toHaveLength(2);
    for (const s of statements) {
      // One statement, one snapshot: a rebuild commits rows and stamped rate
      // together, so a reader can never pair one rebuild's rows with another's
      // rate. The stamp is read ONCE (the materialized CTE leads the
      // statement); the expressions are pinned in listingRebuildSql.test.ts.
      expect(s.text.trimStart().startsWith(LISTING_RATE_CTE_PG)).toBe(true);
      expect(s.text).toContain(`${LISTING_LIQUIDITY_USD_PG} AS "liquidityUsd"`);
      expect(s.text).toContain(`liquidity_native AS "liquidityNative"`);
      expect(s.text).toContain(`updated_at AS "updatedAt"`);
      expect(s.text).not.toMatch(/(^|[^_])liquidity_usd AS "liquidityUsd"/);
    }
  });

  it("the liquidity sort rides the native column NULLS LAST, liquidity_usd breaking ties; the others are unchanged", async () => {
    const { statements, repos } = fakeRepos();
    await repos.tokenListings.list(250, "liquidity");
    await repos.tokenListings.list(250, "volume");
    await repos.tokenListings.list(250, "recent");
    // Native order is the USD order once natives are filled; while they are
    // still NULL (before the first rebuild after the deploy) liquidity_usd
    // orders those rows instead of an arbitrary pick — and NULLS LAST keeps a
    // native-less row (an old writer's insert) out of the top slots, which
    // Postgres's DESC default (NULLS FIRST) would hand it.
    expect(statements[0].text).toMatch(
      /ORDER BY liquidity_native DESC NULLS LAST, liquidity_usd DESC NULLS LAST LIMIT \$1$/,
    );
    expect(statements[1].text).toMatch(/ORDER BY volume_24h_native DESC LIMIT \$1$/);
    expect(statements[2].text).toMatch(/ORDER BY last_ts DESC LIMIT \$1$/);
    for (const s of statements) expect(s.params).toEqual([250]);
  });

  it("the native column and its sort index are defined everywhere; the liquidity_usd index is neither created nor dropped at boot", async () => {
    // Boot DDL: a nullable, default-less ADD COLUMN is metadata-only, and the
    // file is ONE implicit transaction, so it never builds CONCURRENTLY (the
    // operator note shows the by-hand pre-build that turns the CREATE into a no-op).
    const ddl = readFileSync(join(__dirname, "..", "..", "..", "db", "postgres", "schema-dex.sql"), "utf8");
    const code = ddl.replace(/--[^\n]*/g, "");
    expect(code).toContain("ALTER TABLE token_listings ADD COLUMN IF NOT EXISTS liquidity_native DOUBLE PRECISION;");
    expect(code).toContain(
      "CREATE INDEX IF NOT EXISTS idx_token_listings_liquidity_native ON token_listings(liquidity_native DESC NULLS LAST);",
    );
    // …and the operator's by-hand pre-build builds the same definition.
    expect(ddl).toMatch(
      /CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_token_listings_liquidity_native\s+--\s+ON token_listings\(liquidity_native DESC NULLS LAST\);/,
    );
    // The retired liquidity_usd sort index: no CREATE (fresh installs never
    // get it) and no boot DROP — a boot DROP would make every later boot of
    // pre-change code rebuild it inside the locked schema transaction. It is
    // dropped BY HAND (DROP INDEX CONCURRENTLY) once every role runs this code.
    expect(code).not.toMatch(/CREATE INDEX[^;]*\bidx_token_listings_liquidity\b/);
    expect(code).not.toMatch(/DROP INDEX[^;]*\bidx_token_listings_liquidity\b/);
    expect(ddl).toContain("DROP INDEX CONCURRENTLY IF EXISTS idx_token_listings_liquidity;"); // the by-hand recipe
    expect(code).not.toContain("CONCURRENTLY");
    // The ALTER precedes the index on its column (a fresh apply runs top to bottom).
    expect(code.indexOf("ADD COLUMN IF NOT EXISTS liquidity_native")).toBeLessThan(
      code.indexOf("idx_token_listings_liquidity_native ON"),
    );

    // The fresh-DB guard creates the same shape.
    const { statements, repos } = fakeRepos();
    await repos.tokenListings.replaceAll([]);
    const guard = statements.map((s) => s.text).join("\n");
    expect(guard).toMatch(/CREATE TABLE IF NOT EXISTS token_listings \([^;]*liquidity_native\s+DOUBLE PRECISION/);
    expect(guard).toContain("idx_token_listings_liquidity_native ON token_listings(liquidity_native DESC NULLS LAST)");
    expect(guard).not.toMatch(/\bidx_token_listings_liquidity\b/);

    // The SQLite mirror: same column and index; a fresh store never gets the
    // retired index, and an existing store keeps it through migrate (no boot drop).
    const env = makeEnv();
    const sqlite = env.db.db;
    const cols = (sqlite.prepare(`PRAGMA table_info(token_listings)`).all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toContain("liquidity_native");
    const indexes = () =>
      (sqlite.prepare(`PRAGMA index_list(token_listings)`).all() as Array<{ name: string }>).map((i) => i.name);
    expect(indexes()).toContain("idx_token_listings_liquidity_native");
    expect(indexes()).not.toContain("idx_token_listings_liquidity");
    const indexed = (sqlite.prepare(`PRAGMA index_info('idx_token_listings_liquidity_native')`).all() as Array<{ name: string }>)
      .map((c) => c.name);
    expect(indexed).toEqual(["liquidity_native"]);
    sqlite.exec("CREATE INDEX idx_token_listings_liquidity ON token_listings(liquidity_usd DESC)");
    (env.db as unknown as { migrate(): void }).migrate();
    expect(indexes()).toContain("idx_token_listings_liquidity");
  });
});

describe("PgIngestGapRepository", () => {
  it("records a gap idempotently on its (from_block, to_block) key", async () => {
    const { statements, repos } = fakeRepos();
    await repos.ingestGaps.record({ fromBlock: 100, toBlock: 200, createdTs: 1 });

    expect(statements).toHaveLength(1);
    expect(statements[0].text).toContain("INSERT INTO ingest_gaps");
    // The crash between "record gap" and "rewrite watermark" re-records the
    // same range on restart; the conflict clause is what collapses that.
    expect(statements[0].text).toContain("ON CONFLICT (from_block, to_block) DO NOTHING");
    expect(statements[0].params).toEqual([100, 200, 1]);
  });

  it("advance re-keys the row and delete addresses the moved key", async () => {
    const { statements, repos } = fakeRepos();
    await repos.ingestGaps.advance(100, 200, 150);
    await repos.ingestGaps.delete(150, 200);

    expect(statements[0].text).toContain("UPDATE ingest_gaps SET from_block=$3");
    expect(statements[0].params).toEqual([100, 200, 150]);
    expect(statements[1].text).toContain("DELETE FROM ingest_gaps");
    expect(statements[1].params).toEqual([150, 200]);
  });

  it("park flips the status and list() serves only pending rows", async () => {
    const { statements, repos } = fakeRepos();
    await repos.ingestGaps.park(100, 200);
    await repos.ingestGaps.list();

    // Parked, not deleted: the range is still owed; it just leaves the drain loop.
    expect(statements[0].text).toContain("UPDATE ingest_gaps SET status='parked'");
    expect(statements[0].params).toEqual([100, 200]);
    expect(statements[1].text).toContain("WHERE status='pending'");
  });

  it("listAll reads both statuses, lowest range first, and maps the status", async () => {
    const statements: string[] = [];
    const rows = [
      { from_block: 100, to_block: 200, created_ts: 1, status: "parked" },
      { from_block: 300, to_block: 400, created_ts: 2, status: "pending" },
    ];
    const exec: PgExecutor = {
      query: async (text: string) => {
        statements.push(text);
        return { rows, rowCount: rows.length };
      },
    } as never;
    const repos = createPgDexRepositories(
      { exec, withTransaction: (fn: (e: PgExecutor) => Promise<unknown>) => fn(exec) } as never,
      makeEnv().db,
    );

    expect(await repos.ingestGaps.listAll()).toEqual([
      { fromBlock: 100, toBlock: 200, createdTs: 1, status: "parked" },
      { fromBlock: 300, toBlock: 400, createdTs: 2, status: "pending" },
    ]);
    expect(statements[0]).not.toContain("WHERE");
    expect(statements[0]).toContain("ORDER BY from_block ASC, to_block ASC");
  });

  it("summary is one aggregate that splits pending blocks at the bound with LEAST/GREATEST", async () => {
    const { statements, repos } = fakeRepos();
    await repos.ingestGaps.summary(71_981_746);

    expect(statements).toHaveLength(1);
    const sql = statements[0].text.replace(/\s+/g, " ");
    expect(sql).toContain("FROM ingest_gaps");
    // A range straddling the node's head is split at it, not counted whole.
    expect(sql).toContain(
      "SUM(LEAST(to_block, $1::bigint) - from_block + 1) FILTER (WHERE status='pending' AND from_block <= $1::bigint)",
    );
    expect(sql).toContain(
      "SUM(to_block - GREATEST(from_block, $1::bigint + 1) + 1) FILTER (WHERE status='pending' AND to_block > $1::bigint)",
    );
    expect(sql).toContain("SUM(to_block - from_block + 1) FILTER (WHERE status='parked')");
    expect(sql).toContain("MAX(to_block) FILTER (WHERE status='pending')");
    expect(statements[0].params).toEqual([71_981_746]);
  });

  it("summary without a bound passes MAX_SAFE_INTEGER so every pending block is drainable and $1 + 1 cannot overflow", async () => {
    const { statements, repos } = fakeRepos();
    await repos.ingestGaps.summary();
    await repos.ingestGaps.summary(Number.NaN);
    expect(statements.map((s) => s.params)).toEqual([[Number.MAX_SAFE_INTEGER], [Number.MAX_SAFE_INTEGER]]);
  });

  it("summary maps the aggregate row, and an empty result to zeros", async () => {
    const row = {
      pending: 1_165,
      parked: 428,
      pending_blocks: 8_445_145,
      parked_blocks: 1_703_816,
      oldest: 66_580_093,
      newest: 76_875_262,
      drainable_blocks: 3_551_629,
      blocked_blocks: 4_893_516,
    };
    let rows: unknown[] = [row];
    const exec: PgExecutor = { query: async () => ({ rows, rowCount: rows.length }) } as never;
    const repos = createPgDexRepositories(
      { exec, withTransaction: (fn: (e: PgExecutor) => Promise<unknown>) => fn(exec) } as never,
      makeEnv().db,
    );
    expect(await repos.ingestGaps.summary(71_981_746)).toEqual({
      pending: 1_165,
      parked: 428,
      pendingBlocks: 8_445_145,
      parkedBlocks: 1_703_816,
      oldestPendingFrom: 66_580_093,
      newestPendingTo: 76_875_262,
      drainableBlocks: 3_551_629,
      blockedBlocks: 4_893_516,
    });
    rows = [];
    expect(await repos.ingestGaps.summary(1)).toEqual({
      pending: 0,
      parked: 0,
      pendingBlocks: 0,
      parkedBlocks: 0,
      oldestPendingFrom: null,
      newestPendingTo: null,
      drainableBlocks: 0,
      blockedBlocks: 0,
    });
  });
});

describe("PgSwapArchiveRepository.insertMany", () => {
  const archived = (txHash: string, logIndex: number) => ({
    txHash,
    logIndex,
    pair: "0xPOOL",
    trader: "0xT",
    side: "buy",
    amountUsd: 1,
    amountNative: 1,
    priceUsd: 1,
    ts: 1,
    block: 1,
  });

  it("asks Postgres to report the genuinely-inserted (tx_hash, log_index) keys", async () => {
    const { statements, repos } = fakeRepos();
    await repos.swapArchive.insertMany([archived("0xa", 0)]);

    expect(statements).toHaveLength(1);
    // Same DO NOTHING + RETURNING mechanism as the swaps insert — the new-row
    // report SwapArchiveBackfiller feeds the additive trader rollup from.
    expect(statements[0].text).toContain(
      "ON CONFLICT (tx_hash, log_index) DO NOTHING RETURNING tx_hash, log_index",
    );
  });

  it("maps the RETURNING rows to typed keys", async () => {
    // The pool dropped 0xa as a conflict and returned only 0xb.
    const exec: PgExecutor = {
      query: async <T>() => ({ rows: [{ tx_hash: "0xb", log_index: 3 }] as T[], rowCount: 1 }),
    };
    const pg = { exec, withTransaction: (fn: (e: PgExecutor) => Promise<unknown>) => fn(exec) };
    const repos = createPgDexRepositories(pg as never, makeEnv().db);

    expect(await repos.swapArchive.insertMany([archived("0xa", 0), archived("0xb", 3)])).toEqual([
      { txHash: "0xb", logIndex: 3 },
    ]);
  });
});

describe("PgDexMetaRepository (dex_meta)", () => {
  it("reads and upserts against dex_meta, never the explorer's meta table", async () => {
    const { statements, repos } = fakeRepos();
    await repos.meta.get("lastProcessedBlock");
    await repos.meta.set("lastProcessedBlock", "123");

    expect(statements[0].text).toContain("SELECT value FROM dex_meta WHERE key=$1");
    expect(statements[0].params).toEqual(["lastProcessedBlock"]);
    expect(statements[1].text).toContain("INSERT INTO dex_meta");
    expect(statements[1].text).toContain("ON CONFLICT(key) DO UPDATE SET value = excluded.value");
    expect(statements[1].params).toEqual(["lastProcessedBlock", "123"]);
    for (const s of statements) expect(s.text).not.toMatch(/FROM meta\b|INTO meta\b/);
  });

  it("getNumber parses the stored string and drops non-numeric junk", async () => {
    const { repos } = fakeReposWithRows([{ value: "42" }]);
    expect(await repos.meta.getNumber("lastProcessedBlock")).toBe(42);

    const { repos: junk } = fakeReposWithRows([{ value: "not-a-number" }]);
    expect(await junk.meta.getNumber("lastProcessedBlock")).toBeUndefined();
  });

  it("setNumber round-trips through set as a string", async () => {
    const { statements, repos } = fakeRepos();
    await repos.meta.setNumber("backfillFloorReached", 777);
    expect(statements[0].params).toEqual(["backfillFloorReached", "777"]);
  });
});

/**
 * A fake Pg whose dex_meta actually stores rows, so the migration's marker
 * check, bulk copy and idempotency can be exercised end to end without a
 * server. Multi-row INSERTs (bulkInsert) carry params as [k1,v1,k2,v2,…].
 */
function fakePgWithMetaStore(existing: Record<string, string> = {}) {
  const store = new Map(Object.entries(existing));
  let inserts = 0;
  let transactions = 0;
  const exec: PgExecutor = {
    query: async <T>(text: string, params?: readonly unknown[]) => {
      const p = [...(params ?? [])];
      if (text.includes("SELECT value FROM dex_meta")) {
        const v = store.get(String(p[0]));
        return {
          rows: (v === undefined ? [] : [{ value: v }]) as T[],
          rowCount: v === undefined ? 0 : 1,
        };
      }
      if (text.includes("INSERT INTO dex_meta")) {
        inserts++;
        for (let i = 0; i + 1 < p.length; i += 2) store.set(String(p[i]), String(p[i + 1]));
        return { rows: [] as T[], rowCount: p.length / 2 };
      }
      return { rows: [] as T[], rowCount: 0 };
    },
  };
  const pg = {
    exec,
    query: async (text: string, params?: readonly unknown[]) => (await exec.query(text, params)).rows,
    withTransaction: async (fn: (e: PgExecutor) => Promise<unknown>) => {
      transactions++;
      return fn(exec);
    },
  };
  return {
    pg,
    store,
    get inserts() {
      return inserts;
    },
    get transactions() {
      return transactions;
    },
  };
}

describe("migrateDexMetaToPg", () => {
  it("copies every SQLite meta row into dex_meta and stamps the marker, in one transaction", async () => {
    const env = makeEnv();
    await env.repos.meta.set("lastProcessedBlock", "12345");
    await env.repos.meta.set("candlesBackfilledFromSwapsV2", "1");
    const fake = fakePgWithMetaStore();

    const copied = await migrateDexMetaToPg(fake.pg as never, env.db, env.logger);

    expect(copied).toBe(2);
    expect(fake.store.get("lastProcessedBlock")).toBe("12345");
    expect(fake.store.get("candlesBackfilledFromSwapsV2")).toBe("1");
    // Marker written INSIDE the same transaction as the rows — all or nothing.
    expect(fake.store.has(DEX_META_MIGRATED_KEY)).toBe(true);
    expect(fake.transactions).toBe(1);
  });

  it("is idempotent: a second boot sees the marker and copies nothing", async () => {
    const env = makeEnv();
    await env.repos.meta.set("lastProcessedBlock", "12345");
    const fake = fakePgWithMetaStore();

    expect(await migrateDexMetaToPg(fake.pg as never, env.db, env.logger)).toBe(1);
    const insertsAfterFirst = fake.inserts;

    // The PG watermark has since advanced past the SQLite copy…
    fake.store.set("lastProcessedBlock", "99999");
    // …and the re-run must not clobber it back.
    expect(await migrateDexMetaToPg(fake.pg as never, env.db, env.logger)).toBeNull();
    expect(fake.inserts).toBe(insertsAfterFirst);
    expect(fake.store.get("lastProcessedBlock")).toBe("99999");
  });

  it("skips (marker only) when the marker predates this boot entirely", async () => {
    const env = makeEnv();
    await env.repos.meta.set("lastProcessedBlock", "12345");
    const fake = fakePgWithMetaStore({ [DEX_META_MIGRATED_KEY]: "2026-08-01T00:00:00.000Z" });

    expect(await migrateDexMetaToPg(fake.pg as never, env.db, env.logger)).toBeNull();
    expect(fake.inserts).toBe(0);
    expect(fake.store.has("lastProcessedBlock")).toBe(false);
  });

  it("leaves the SQLite meta table untouched (the rollback story)", async () => {
    const env = makeEnv();
    await env.repos.meta.set("lastProcessedBlock", "12345");
    const fake = fakePgWithMetaStore();

    await migrateDexMetaToPg(fake.pg as never, env.db, env.logger);

    // Still exactly the seeded row — the migration is read-only on SQLite, so
    // flipping DEX_META_BACKEND back to "sqlite" resumes from this state.
    expect(await env.repos.meta.get("lastProcessedBlock")).toBe("12345");
    expect(await env.repos.meta.get(DEX_META_MIGRATED_KEY)).toBeUndefined();
  });
});

describe("IRepositories.transaction (Pg)", () => {
  /** Statement-capturing pg that counts how many real transactions open. */
  function countingPg() {
    const statements: string[] = [];
    let transactions = 0;
    const exec: PgExecutor = {
      query: async <T>(text: string) => {
        statements.push(text);
        return { rows: [] as T[], rowCount: 0 };
      },
    };
    const pg = {
      exec,
      withTransaction: async (fn: (e: PgExecutor) => Promise<unknown>) => {
        transactions++;
        return fn(exec);
      },
    };
    return {
      pg,
      statements,
      get transactions() {
        return transactions;
      },
    };
  }

  it("runs the whole five-write flush shape on ONE transaction — no nested BEGIN", async () => {
    const fake = countingPg();
    const repos = createPgDexRepositories(fake.pg as never, makeEnv().db);

    await repos.transaction(async (tx) => {
      await tx.swaps.insertMany([swapRow("1-0")]);
      // Deltas carry the chain-position guards (see CandleBucketDelta) — the
      // guarded upserts ride the same transaction as everything else.
      await tx.candles.touchMany([
        {
          pair: "0xp",
          intervalSec: 60,
          time: 0,
          open: 1,
          high: 1,
          low: 1,
          close: 1,
          volume: 1,
          openBlock: 1,
          openLogIndex: 0,
          closeBlock: 1,
          closeLogIndex: 0,
        },
      ]);
      await tx.pairHourly.touchMany([
        {
          pair: "0xp",
          hour: 0,
          volumeUsd: 1,
          volumeNative: 1,
          txCount: 1,
          priceOpen: 1,
          priceClose: 1,
          openBlock: 1,
          openLogIndex: 0,
          closeBlock: 1,
          closeLogIndex: 0,
        },
      ]);
      await tx.traderStats.applyMany([delta({})]);
      await tx.swapArchive.insertMany([
        {
          txHash: "0xa",
          logIndex: 0,
          pair: "0xp",
          trader: "0xt",
          side: "buy",
          amountUsd: 1,
          amountNative: 1,
          priceUsd: 1,
          ts: 1,
          block: 1,
        },
      ]);
      // The watermark CAN ride the same client too (the seam LogPoller would
      // need if the watermark ever joins the flush transaction).
      await tx.meta.setNumber("lastProcessedBlock", 1);
    });

    // Pre-P1 this shape opened FIVE transactions (each repo call its own).
    expect(fake.transactions).toBe(1);
    expect(fake.statements).toHaveLength(6);
  });

  it("standalone repo calls still open their own per-call transaction", async () => {
    const fake = countingPg();
    const repos = createPgDexRepositories(fake.pg as never, makeEnv().db);

    await repos.swaps.insertMany([swapRow("1-0")]);
    await repos.traderStats.applyMany([delta({})]);

    expect(fake.transactions).toBe(2);
  });
});

/**
 * The Live Feed's dust floor reaches SQL, and the WHERE clause is assembled at
 * call time — so the placeholder numbering shifts depending on which filters
 * are present. That is exactly the kind of thing that silently binds the limit
 * to the wrong slot, so pin every combination.
 */
describe("swaps.recent filters", () => {
  it("filters on ts alone when no floor is given", async () => {
    const { statements, repos } = fakeRepos();
    await repos.swaps.recent(100, 1700);
    expect(statements).toHaveLength(1);
    expect(statements[0].text).toContain("WHERE ts >= $1");
    expect(statements[0].text).not.toContain("amount_usd");
    expect(statements[0].params).toEqual([1700, 100]);
  });

  it("filters on the floor alone when no window is given", async () => {
    const { statements, repos } = fakeRepos();
    await repos.swaps.recent(100, undefined, 10);
    expect(statements[0].text).toContain("WHERE amount_usd >= $1");
    expect(statements[0].params).toEqual([10, 100]);
  });

  it("numbers both placeholders in order, with the limit last", async () => {
    const { statements, repos } = fakeRepos();
    await repos.swaps.recent(250, 1700, 1000);
    expect(statements[0].text).toContain("WHERE ts >= $1 AND amount_usd >= $2");
    expect(statements[0].text).toContain("LIMIT $3");
    expect(statements[0].params).toEqual([1700, 1000, 250]);
  });

  it("omits the WHERE entirely when neither filter applies", async () => {
    const { statements, repos } = fakeRepos();
    await repos.swaps.recent(50);
    expect(statements[0].text).not.toContain("WHERE");
    expect(statements[0].params).toEqual([50]);
  });

  it("treats a zero or negative floor as no floor, never as `>= 0`", async () => {
    const { statements, repos } = fakeRepos();
    await repos.swaps.recent(50, undefined, 0);
    expect(statements[0].text).not.toContain("amount_usd");
    expect(statements[0].params).toEqual([50]);
  });
});

describe("PgPairRepository.listByToken TTL cache (the 1.14B-call storm)", () => {
  const BY_TOKEN_SQL = "token0=$1 OR token1=$1";
  const pair = {
    address: "0xpaircache00000000000000000000000000000000",
    token0: "0xaaa0000000000000000000000000000000000000",
    token1: "0xbbb0000000000000000000000000000000000000",
    factory: "0xfac",
    createdBlock: 1,
    reserve0: "0",
    reserve1: "0",
    version: "v2" as const,
    sqrtPriceX96: null,
    feeTier: 3000,
    lastBlock: 1,
    lastTs: 1_700_000_000,
  };

  it("serves a repeat read within the TTL from memory — one query, not two", async () => {
    const { statements, repos } = fakeRepos();
    await repos.pairs.listByToken("0xAAA0000000000000000000000000000000000000");
    await repos.pairs.listByToken("0xaaa0000000000000000000000000000000000000");
    expect(statements.filter((s) => s.text.includes(BY_TOKEN_SQL))).toHaveLength(1);
  });

  it("upsert invalidates BOTH sides' entries, so a new pair is visible instantly", async () => {
    const { statements, repos } = fakeRepos();
    await repos.pairs.listByToken(pair.token0);
    await repos.pairs.listByToken(pair.token1);
    await repos.pairs.upsert(pair);
    await repos.pairs.listByToken(pair.token0);
    await repos.pairs.listByToken(pair.token1);
    // 2 before the upsert + 2 re-reads after invalidation.
    expect(statements.filter((s) => s.text.includes(BY_TOKEN_SQL))).toHaveLength(4);
  });

  it("keys per token — one token's entry never serves another", async () => {
    const { statements, repos } = fakeRepos();
    await repos.pairs.listByToken(pair.token0);
    await repos.pairs.listByToken(pair.token1);
    expect(statements.filter((s) => s.text.includes(BY_TOKEN_SQL))).toHaveLength(2);
  });
});

describe("PgPairRepository.listByToken cache under the router's fan-out (the 5.88B-call storm)", () => {
  const BY_TOKEN_SQL = "token0=$1 OR token1=$1";
  const hub = "0xhub0000000000000000000000000000000000000";

  it("keeps a hot hub resident while more distinct tokens than the cap stream through", async () => {
    // 2026-09-03..10-05: the two-hop price router touched >4,096 distinct
    // tokens per TTL window, the old cache wiped itself whenever it filled,
    // and the hub entries it existed to protect were refetched ~1,300x/s.
    const { statements, repos } = fakeRepos();
    const byToken = () => statements.filter((s) => s.text.includes(BY_TOKEN_SQL));
    const TAIL = 40_000; // above the 32,768-entry cap
    for (let i = 0; i < TAIL; i++) {
      if (i % 500 === 0) await repos.pairs.listByToken(hub);
      await repos.pairs.listByToken(`0xtail${i.toString(16).padStart(36, "0")}`);
    }
    const hubReads = byToken().filter((s) => s.params[0] === hub);
    expect(hubReads).toHaveLength(1); // every later hub read was a cache hit

    // The cap is still enforced: the oldest tail entry is gone, the newest is not.
    const before = byToken().length;
    await repos.pairs.listByToken(`0xtail${(TAIL - 1).toString(16).padStart(36, "0")}`);
    expect(byToken().length).toBe(before); // newest: hit
    await repos.pairs.listByToken(`0xtail${(0).toString(16).padStart(36, "0")}`);
    expect(byToken().length).toBe(before + 1); // oldest: evicted, refetched
  });
});

describe("PgPairRepository.listByToken single-flight (concurrent misses share one query)", () => {
  const BY_TOKEN_SQL = "token0=$1 OR token1=$1";
  const T = "0xhub0000000000000000000000000000000000000";

  function deferredRepos() {
    const statements: Array<{ text: string; params: unknown[] }> = [];
    let release!: (rows: unknown[]) => void;
    let fail!: (err: Error) => void;
    const exec: PgExecutor = {
      query: async <R>(text: string, params?: readonly unknown[]) => {
        statements.push({ text, params: [...(params ?? [])] });
        const rows = await new Promise<unknown[]>((res, rej) => {
          release = res;
          fail = rej;
        });
        return { rows: rows as R[], rowCount: rows.length };
      },
    };
    const pg = { exec, withTransaction: (fn: (e: PgExecutor) => Promise<unknown>) => fn(exec) };
    const repos = createPgDexRepositories(pg as never, makeEnv().db);
    return { statements, repos, release: () => release([]), fail: (e: Error) => fail(e) };
  }

  it("three concurrent lookups of one token issue ONE query and all get the same rows", async () => {
    const { statements, repos, release } = deferredRepos();
    const a = repos.pairs.listByToken(T);
    const b = repos.pairs.listByToken(T.toUpperCase().replace("0XHUB", "0xhub"));
    const c = repos.pairs.listByToken(T);
    await new Promise((r) => setImmediate(r)); // let all three reach the miss path
    expect(statements.filter((s) => s.text.includes(BY_TOKEN_SQL))).toHaveLength(1);
    release();
    const [ra, rb, rc] = await Promise.all([a, b, c]);
    expect(ra).toBe(rb);
    expect(rb).toBe(rc);
    // The settled fetch is cached: a fourth read is a hit, not a query.
    await repos.pairs.listByToken(T);
    expect(statements.filter((s) => s.text.includes(BY_TOKEN_SQL))).toHaveLength(1);
    // Every concurrent lookup missed the cache (3), two joined the in-flight fetch, the fourth hit.
    expect(repos.pairs.listByTokenCacheStats?.()).toMatchObject({ joined: 2, hits: 1, misses: 3 });
  });

  it("a failed fetch rejects every joiner and clears the in-flight slot so the next read retries", async () => {
    const { statements, repos, fail } = deferredRepos();
    const a = repos.pairs.listByToken(T);
    const b = repos.pairs.listByToken(T);
    await new Promise((r) => setImmediate(r));
    fail(new Error("pool timeout"));
    await expect(a).rejects.toThrow("pool timeout");
    await expect(b).rejects.toThrow("pool timeout");
    const again = repos.pairs.listByToken(T); // a fresh query, not a stale rejection
    await new Promise((r) => setImmediate(r));
    expect(statements.filter((s) => s.text.includes(BY_TOKEN_SQL))).toHaveLength(2);
    void again.catch(() => {}); // left pending by the fake; never awaited
  });
});

describe("PgTraderPnlRepository Top Traders board refresh", () => {
  const DATA_COLUMNS = [
    "realized_pnl",
    "volume_usd",
    "trade_count",
    "priced_trade_count",
    "token_count",
    "win_tokens",
    "loss_tokens",
    "first_ts",
    "last_ts",
  ];
  const REFRESH_SQL = "WITH agg AS";
  const nowSec = () => Math.floor(Date.now() / 1000);

  /**
   * A fake Postgres that keeps just enough state to read back what the board
   * methods wrote: dex_meta as a map, MAX(computed_ts) as one canned value,
   * and the refresh statement's written-row count. Every statement records
   * which transaction it rode (null = the autocommit pool).
   */
  function boardDb(opts: { written?: number; maxRowTs?: string | null } = {}) {
    const statements: Array<{ text: string; params: unknown[]; tx: number | null }> = [];
    const meta = new Map<string, string>();
    let maxRowTs = opts.maxRowTs ?? null;
    let transactions = 0;
    const mkExec = (tx: number | null): PgExecutor => ({
      query: async <T>(text: string, params?: readonly unknown[]) => {
        const p = [...(params ?? [])];
        statements.push({ text, params: p, tx });
        let rows: unknown[] = [];
        if (text.includes(REFRESH_SQL)) rows = [{ n: String(opts.written ?? 0) }];
        else if (text.includes("INSERT INTO dex_meta")) meta.set(String(p[0]), String(p[1]));
        else if (text.includes("SELECT value FROM dex_meta")) {
          const v = meta.get(String(p[0]));
          rows = v === undefined ? [] : [{ value: v }];
        } else if (text.includes("DELETE FROM dex_meta")) meta.delete(String(p[0]));
        else if (text.includes("MAX(computed_ts)")) rows = [{ c: maxRowTs }];
        else if (text.trim() === "DELETE FROM trader_leaderboard") maxRowTs = null;
        return { rows: rows as T[], rowCount: rows.length };
      },
    });
    const pg = {
      exec: mkExec(null),
      withTransaction: async (fn: (e: PgExecutor) => Promise<unknown>) => fn(mkExec(++transactions)),
    };
    const repos = createPgDexRepositories(pg as never, makeEnv().db);
    return { statements, meta, repos, transactions: () => transactions };
  }

  it("keeps the scoped delete + upsert that survive repeat refreshes (the duplicate-key trap)", async () => {
    const { statements, repos } = boardDb();
    await repos.traderPnl.refreshLeaderboard({ minTrades: 5, minVolumeUsd: 500, computedTs: 1234 });
    const sql = statements.find((s) => s.text.includes(REFRESH_SQL));
    // Sibling data-modifying CTEs share one snapshot: a blanket DELETE beside
    // a plain INSERT of the same traders raised duplicate key on every
    // refresh after the first and froze the board. The delete must stay
    // scoped to traders who left the floors, and the insert must upsert.
    expect(sql?.text).toMatch(
      /DELETE FROM trader_leaderboard b\s+WHERE NOT EXISTS \(SELECT 1 FROM agg a WHERE a\.trader = b\.trader\)/,
    );
    expect(sql?.text).not.toMatch(/DELETE FROM trader_leaderboard\s*\)/);
    expect(sql?.text).toContain("ON CONFLICT (trader) DO UPDATE SET");
    expect(sql?.params).toEqual([5, 500, 1234]);
  });

  it("writes only rows whose figures moved — both guards compare every data column, never computed_ts", async () => {
    const { statements, repos } = boardDb();
    await repos.traderPnl.refreshLeaderboard({ minTrades: 5, minVolumeUsd: 500, computedTs: 1234 });
    const sql = statements.find((s) => s.text.includes(REFRESH_SQL))?.text ?? "";

    // Stamping computed_ts on every row rewrote the whole board each 10
    // minutes whether or not a number moved (838M UPDATEs in 16 days on ~277k
    // rows). The guards must cover every data column — and NEVER computed_ts,
    // or the stamp alone forces the very write they exist to prevent.
    //
    // 1. The NOT EXISTS keeps an unchanged trader out of the INSERT, because
    //    Postgres locks every conflicting row before testing a DO UPDATE
    //    WHERE — and the lock alone dirties the page and logs WAL.
    const ins = sql.split("ins AS (")[1] ?? "";
    const preFilter = ins.split("WHERE NOT EXISTS")[1]?.split("ON CONFLICT")[0] ?? "";
    expect(preFilter).toContain("IS NOT DISTINCT FROM");
    for (const col of DATA_COLUMNS) {
      expect(preFilter).toContain(`b.${col}`);
      expect(preFilter).toContain(`a.${col}`);
    }
    expect(preFilter).not.toContain("computed_ts");

    // 2. The DO UPDATE WHERE re-tests against the row as locked.
    const doUpdate = sql.split("DO UPDATE SET")[1]?.split("RETURNING")[0] ?? "";
    const parts = doUpdate.split("WHERE");
    expect(parts).toHaveLength(2);
    expect(parts[1]).toContain("IS DISTINCT FROM");
    for (const col of DATA_COLUMNS) {
      expect(parts[1]).toContain(`trader_leaderboard.${col}`);
      expect(parts[1]).toContain(`EXCLUDED.${col}`);
    }
    expect(parts[1]).not.toContain("computed_ts");
    // A row that DID change still records when: computed_ts = "row last changed".
    expect(parts[0]).toContain("computed_ts = EXCLUDED.computed_ts");
  });

  it("stamps board freshness in dex_meta inside the refresh's own transaction, after the upsert", async () => {
    const now = nowSec();
    const db = boardDb({ written: 3, maxRowTs: String(now - 3_600) });
    await db.repos.traderPnl.refreshLeaderboard({ minTrades: 5, minVolumeUsd: 500, computedTs: now });

    // A rolled-back refresh must not claim to have run, so the stamp commits
    // with the rows: one transaction, nothing on the autocommit pool.
    expect(db.transactions()).toBe(1);
    expect(db.statements.every((s) => s.tx === 1)).toBe(true);
    const texts = db.statements.map((s) => s.text);
    expect(texts[0]).toBe(`SET LOCAL work_mem = '512MB'`);
    const refreshIdx = texts.findIndex((t) => t.includes(REFRESH_SQL));
    const stampIdx = texts.findIndex((t) => t.includes("INSERT INTO dex_meta"));
    expect(refreshIdx).toBe(1);
    expect(stampIdx).toBeGreaterThan(refreshIdx);
    expect(db.statements[stampIdx].params).toEqual([META_TRADER_LEADERBOARD_COMPUTED_TS, String(now)]);

    // Read back: the board time, not the newest row's computed_ts.
    await expect(db.repos.traderPnl.leaderboardComputedTs()).resolves.toBe(now);
  });

  it("a steady refresh writes 0 rows yet still advances the board's freshness", async () => {
    // RETURNING covers only rows the upsert wrote, so 0 is the steady state,
    // not an empty board or a failure — and the page's "refreshed N ago" must
    // keep moving even though no row's computed_ts did.
    const now = nowSec();
    const db = boardDb({ written: 0, maxRowTs: String(now - 86_400) });
    db.meta.set(META_TRADER_LEADERBOARD_COMPUTED_TS, String(now - 600));
    await expect(
      db.repos.traderPnl.refreshLeaderboard({ minTrades: 5, minVolumeUsd: 500, computedTs: now }),
    ).resolves.toBe(0);
    await expect(db.repos.traderPnl.leaderboardComputedTs()).resolves.toBe(now);
  });

  it("leaderboardComputedTs takes a fresh stamp in one lookup, without scanning the board", async () => {
    // Just inside the trust window: still the one-lookup fast path.
    const stamp = nowSec() - (LEADERBOARD_STAMP_TRUST_SEC - 60);
    const db = boardDb({ maxRowTs: String(stamp - 86_400) });
    db.meta.set(META_TRADER_LEADERBOARD_COMPUTED_TS, String(stamp));
    await expect(db.repos.traderPnl.leaderboardComputedTs()).resolves.toBe(stamp);
    expect(db.statements).toHaveLength(1);
    expect(db.statements[0].text).toContain("SELECT value FROM dex_meta");
    expect(db.statements[0].params).toEqual([META_TRADER_LEADERBOARD_COMPUTED_TS]);
  });

  it("past the trust window a newer row time wins — a pre-stamp build may be writing the board", async () => {
    // A rolled-back indexer (or an old one beside a new API mid-deploy) still
    // refreshes and restamps rows but never the stamp. Trusted forever, the
    // stamp would freeze "refreshed X ago" while the board kept refreshing.
    const now = nowSec();
    const stamp = now - (LEADERBOARD_STAMP_TRUST_SEC + 60);
    const db = boardDb({ maxRowTs: String(now - 60) });
    db.meta.set(META_TRADER_LEADERBOARD_COMPUTED_TS, String(stamp));
    await expect(db.repos.traderPnl.leaderboardComputedTs()).resolves.toBe(now - 60);
    expect(db.statements.map((s) => s.text).some((t) => t.includes("MAX(computed_ts)"))).toBe(true);
  });

  it("past the trust window the stamp still wins over older rows — a stalled job reads as stale, not older", async () => {
    // Only stamp-writing builds wrote here: no row is newer than the stamp, so
    // the slower path returns the stamp itself and the page tells the truth
    // about how long the refresh has been stalled.
    const now = nowSec();
    const stamp = now - 7_200;
    const db = boardDb({ maxRowTs: String(now - 86_400) });
    db.meta.set(META_TRADER_LEADERBOARD_COMPUTED_TS, String(stamp));
    await expect(db.repos.traderPnl.leaderboardComputedTs()).resolves.toBe(stamp);
  });

  it("past the trust window an empty board reads as no board, even with a stamp left behind", async () => {
    // A pre-stamp build's clear empties the rows but leaves the stamp. The
    // page must not print "refreshed N ago" beside "the first board computes
    // after the PnL history seed completes" — MAX over an empty board is null.
    const db = boardDb({ maxRowTs: null });
    db.meta.set(META_TRADER_LEADERBOARD_COMPUTED_TS, String(nowSec() - 7_200));
    await expect(db.repos.traderPnl.leaderboardComputedTs()).resolves.toBeNull();
  });

  it("falls back to MAX(computed_ts) when the stamp is absent (first boot after the deploy)", async () => {
    // A board written before the stamp existed: every row still carries the
    // last full rewrite's time, so MAX is that refresh's time.
    const legacy = boardDb({ maxRowTs: "1700000000" });
    await expect(legacy.repos.traderPnl.leaderboardComputedTs()).resolves.toBe(1700000000);
    expect(legacy.statements.map((s) => s.text).some((t) => t.includes("MAX(computed_ts)"))).toBe(true);

    // Never computed at all: no stamp, no rows.
    const virgin = boardDb({ maxRowTs: null });
    await expect(virgin.repos.traderPnl.leaderboardComputedTs()).resolves.toBeNull();
  });

  it("clearLeaderboard drops the stamp with the rows, so a withheld board reads as never computed", async () => {
    const db = boardDb({ maxRowTs: "1000" });
    db.meta.set(META_TRADER_LEADERBOARD_COMPUTED_TS, "1600");
    await db.repos.traderPnl.clearLeaderboard();

    expect(db.transactions()).toBe(1);
    expect(db.statements.every((s) => s.tx === 1)).toBe(true);
    expect(db.statements.map((s) => s.text.trim())).toContain("DELETE FROM trader_leaderboard");
    const metaDelete = db.statements.find((s) => s.text.includes("DELETE FROM dex_meta"));
    expect(metaDelete?.params).toEqual([META_TRADER_LEADERBOARD_COMPUTED_TS]);
    await expect(db.repos.traderPnl.leaderboardComputedTs()).resolves.toBeNull();
  });
});

describe("Pg pair identity", () => {
  it("conflict writes cannot replace identity or known fees", async () => {
    const { repos, statements } = fakeRepos();
    await repos.pairs.upsert({ address: "0xpool", token0: "0xa", token1: "0xb", factory: "0xfactory",
      version: "v2", feeTier: 3000, sqrtPriceX96: null, createdBlock: 1, reserve0: "1", reserve1: "2",
      lastBlock: 1, lastTs: 1 });
    const update = updateClause(statements);
    for (const field of ["token0", "token1", "factory", "version", "created_block", "reserve0", "reserve1"]) {
      expect(update).not.toMatch(new RegExp(`(?:SET|,)\\s*${field} =`));
    }
    expect(update).toContain("pairs.token0 = EXCLUDED.token0");
    expect(update).toContain("pairs.version = EXCLUDED.version");
    expect(update).toContain("COALESCE(pairs.fee_tier, EXCLUDED.fee_tier)");
    expect(update).toContain("pairs.pool_id IS NOT DISTINCT FROM EXCLUDED.pool_id");
  });
  it("fills only a missing factory, only on a V2 row with the same tokens, and says whether it did", async () => {
    const { repos, statements } = fakeRepos(); // rowCount 0: nothing matched
    await expect(repos.pairs.fillMissingFactory("0xPOOL", "0xA", "0xB", "0xFACTORY")).resolves.toBe(false);
    expect(statements).toHaveLength(1);
    const text = statements[0].text.replace(/\s+/g, " ");
    expect(text).toMatch(/^UPDATE pairs SET factory = \$4 WHERE /);
    expect(text).toContain("address = $1 AND factory = '' AND version = 'v2' AND token0 = $2 AND token1 = $3");
    expect(statements[0].params).toEqual(["0xpool", "0xa", "0xb", "0xfactory"]);
    await expect(fakeReposWithRows([{}]).repos.pairs.fillMissingFactory("0xpool", "0xa", "0xb", "0xf")).resolves.toBe(true);
  });
});
