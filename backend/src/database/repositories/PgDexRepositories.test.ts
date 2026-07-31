import { describe, expect, it } from "vitest";

import type { CandleBucketDelta, PairHourlyDelta } from "../../interfaces";
import { makeEnv } from "../../test/kit";
import type { PgExecutor } from "../PgDatabase";
import { createPgDexRepositories } from "./PgDexRepositories";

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
 * otherwise: candle `open` / hourly `price_open` must stay OUT of the DO UPDATE
 * list so a bucket's open is fixed by whichever write created the row.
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
  // A real in-memory SQLite database backs `meta` only; every Pg statement
  // lands in `statements`.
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
    ...over,
  });

  it("touchMany sends one statement whose DO UPDATE leaves open alone", async () => {
    const { statements, repos } = fakeRepos();
    await repos.candles.touchMany([
      bucket({ time: 0, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 }),
      bucket({ intervalSec: 300, time: 0 }),
    ]);

    const update = updateClause(statements);
    // `open` is insert-only: a bucket's open belongs to the write that created
    // the row. (`\bopen` cannot match the "open" inside a column like
    // price_open because "_" is a word character.)
    expect(update).not.toMatch(/\bopen\s*=/);
    expect(update).toContain("volume = candles.volume + EXCLUDED.volume");
    expect(update).toContain("close = EXCLUDED.close");
    expect(statements[0].params).toHaveLength(16);
    // Pair is lowercased on the way in.
    expect(statements[0].params[0]).toBe("0xpair");
  });

  it("upsertMany dedupes by PK with the last row winning, as the old loop did", async () => {
    const { statements, repos } = fakeRepos();
    await repos.candles.upsertMany([
      bucket({ time: 0, close: 1 }),
      bucket({ time: 0, close: 2 }), // same PK — must supersede the row above
      bucket({ time: 60 }),
    ]);

    expect(statements).toHaveLength(1);
    expect(statements[0].params).toHaveLength(16);
    // Columns per tuple: pair, interval_sec, time, open, high, low, close, volume.
    expect(statements[0].params[6]).toBe(2);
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
    ...over,
  });

  it("touchMany advances tx_count by the folded swap count in one statement", async () => {
    const { statements, repos } = fakeRepos();
    await repos.pairHourly.touchMany([hourly({ txCount: 7, priceOpen: null })]);

    const update = updateClause(statements);
    expect(update).toContain("tx_count = LEAST(pair_hourly.tx_count + EXCLUDED.tx_count");
    // price_open is insert-only, same semantic as the candle open.
    expect(update).not.toMatch(/\bprice_open\s*=/);
    // Columns per tuple: pair, hour, volume_usd, volume_native, tx_count,
    // price_open, price_close — null prices persist as 0 like the old touch.
    expect(statements[0].params).toEqual(["0xpair", 3600, 10, 1, 7, 0, 5]);
  });

  it("upsertMany dedupes by (pair, hour) with the last row winning", async () => {
    const { statements, repos } = fakeRepos();
    await repos.pairHourly.upsertMany([
      hourly({ hour: 0, txCount: 1 }),
      hourly({ hour: 0, txCount: 9 }), // same PK — must supersede the row above
      hourly({ hour: 3600 }),
    ]);

    expect(statements).toHaveLength(1);
    expect(statements[0].params).toHaveLength(14);
    expect(statements[0].params[4]).toBe(9);
  });
});
