import { beforeEach, describe, expect, it, vi } from "vitest";

import { TraderLeaderboardJob, META_TRADER_PNL_SEEDED } from "./TraderLeaderboardJob";
import { META_DEX_LAST_BLOCK, resetLiveLagGateForTests } from "../indexer/dexLivePriority";
import type { IChainClient, ILogger, IMetaRepository, ITraderPnlRepository } from "../interfaces";
import type { PgExecutor } from "../database/PgDatabase";
import {
  createPgDexRepositories,
  META_TRADER_LEADERBOARD_COMPUTED_TS,
} from "../database/repositories/PgDexRepositories";
import { makeEnv } from "../test/kit";

const noop = () => {};
const logger = {
  child: () => ({ info: noop, warn: noop, error: noop, debug: noop }),
} as unknown as ILogger;

function harness(
  opts: {
    seeded?: boolean;
    head?: number;
    lastBlock?: number;
    /** Board's persisted computed_ts, in seconds. null = never computed. */
    computedTs?: number | null;
    /** What refreshLeaderboard resolves: rows written, not board size. */
    written?: number;
  } = {},
) {
  const numbers = new Map<string, number>();
  if (opts.seeded !== false) numbers.set(META_TRADER_PNL_SEEDED, 44_000_000);
  numbers.set(META_DEX_LAST_BLOCK, opts.lastBlock ?? 44_000_000);

  const meta = {
    getNumber: async (k: string) => numbers.get(k),
    setNumber: async (k: string, v: number) => void numbers.set(k, v),
  } as unknown as IMetaRepository;

  const client = {
    getBlockNumber: async () => opts.head ?? 44_000_000,
  } as unknown as IChainClient;

  const refreshLeaderboard = vi.fn(async () => opts.written ?? 42);
  const computedTs = opts.computedTs === undefined ? null : opts.computedTs;
  const traderPnl = {
    refreshLeaderboard,
    leaderboardComputedTs: async () => computedTs,
  } as unknown as ITraderPnlRepository;

  const job = new TraderLeaderboardJob(
    traderPnl,
    { refreshMs: 600_000, minTrades: 5, minVolumeUsd: 500 },
    logger,
    client,
    meta,
  );
  // refresh() is private; the timer is the only public trigger and we do not
  // want to wait 45s for it.
  const tick = () => (job as unknown as { refresh(): Promise<void> }).refresh();
  return { job, tick, refreshLeaderboard, numbers };
}

const nowSec = () => Math.floor(Date.now() / 1000);

/**
 * The job over the REAL Pg repository, on a fake executor that holds only the
 * board's dex_meta stamp and its MAX(computed_ts), with the live tail heavily
 * behind so the job must decide staleness for itself. `boot()` is a fresh job
 * instance (a restart) and returns its tick; `refreshes()` counts aggregates.
 */
function realRepoBoard(opts: { stamp?: number; maxRowTs: number }) {
  const dexMeta = new Map<string, string>();
  if (opts.stamp !== undefined) dexMeta.set(META_TRADER_LEADERBOARD_COMPUTED_TS, String(opts.stamp));
  let refreshes = 0;
  const exec: PgExecutor = {
    query: async <T>(text: string, params?: readonly unknown[]) => {
      const p = [...(params ?? [])];
      let rows: unknown[] = [];
      if (text.includes("WITH agg AS")) {
        refreshes++;
        rows = [{ n: "0" }]; // steady: nothing changed
      } else if (text.includes("INSERT INTO dex_meta")) dexMeta.set(String(p[0]), String(p[1]));
      else if (text.includes("SELECT value FROM dex_meta")) {
        const v = dexMeta.get(String(p[0]));
        rows = v === undefined ? [] : [{ value: v }];
      } else if (text.includes("MAX(computed_ts)")) rows = [{ c: String(opts.maxRowTs) }];
      return { rows: rows as T[], rowCount: rows.length };
    },
  };
  const pg = { exec, withTransaction: (fn: (e: PgExecutor) => Promise<unknown>) => fn(exec) };
  const traderPnl = createPgDexRepositories(pg as never, makeEnv().db).traderPnl;

  const numbers = new Map<string, number>([
    [META_TRADER_PNL_SEEDED, 44_000_000],
    [META_DEX_LAST_BLOCK, 44_000_000],
  ]);
  const meta = { getNumber: async (k: string) => numbers.get(k) } as unknown as IMetaRepository;
  const client = { getBlockNumber: async () => 44_002_000 } as unknown as IChainClient; // heavy lag
  const boot = () => {
    const job = new TraderLeaderboardJob(
      traderPnl,
      { refreshMs: 600_000, minTrades: 5, minVolumeUsd: 500 },
      logger,
      client,
      meta,
    );
    return () => (job as unknown as { refresh(): Promise<void> }).refresh();
  };
  return { boot, refreshes: () => refreshes };
}

describe("TraderLeaderboardJob", () => {
  beforeEach(() => resetLiveLagGateForTests());

  it("withholds the board until the history seed has recorded a watermark", async () => {
    // Otherwise a fresh deploy publishes a ranking built from the minutes
    // since boot under a heading that says "all-time".
    const h = harness({ seeded: false });
    await h.tick();
    expect(h.refreshLeaderboard).not.toHaveBeenCalled();
  });

  it("refreshes once seeded and the tail is healthy", async () => {
    const h = harness({ head: 44_000_050, lastBlock: 44_000_000 });
    await h.tick();
    expect(h.refreshLeaderboard).toHaveBeenCalledTimes(1);
  });

  it("SKIPS a tick while the live tail is far behind, rather than blocking on it", async () => {
    const h = harness({ head: 44_002_000, lastBlock: 44_000_000, computedTs: Math.floor(Date.now()/1000) - 60 });
    await h.tick();
    expect(h.refreshLeaderboard).not.toHaveBeenCalled();
  });

  it("does NOT stand down for routine tail wobble — it issues no RPC", async () => {
    // The shared 500-block line protects the live tail's RPC budget from
    // history jobs. This refresh is one bounded SQL aggregate with no RPC at
    // all, and on a disk-bound box the tail sits above 500 much of the time.
    // Holding it to that line skipped every ordinary tick and let the board
    // reach 48 minutes old in production while printing how fresh it was.
    const h = harness({ head: 44_000_900, lastBlock: 44_000_000, computedTs: Math.floor(Date.now()/1000) - 60 });
    await h.tick();
    expect(h.refreshLeaderboard).toHaveBeenCalledTimes(1);
  });

  it("publishes anyway once the board would go stale — a busy tail must not starve it forever", async () => {
    // Production 2026-08-23: the tail thrashed between skip-ahead and
    // catch-up, lag almost never settled under the resume line, and the board
    // sat empty behind "paused — yielding RPC to live tail". Yielding is
    // right; yielding without a ceiling is not.
    const stale = harness({ head: 44_002_000, lastBlock: 44_000_000, computedTs: Math.floor(Date.now()/1000) - 3600 });
    await stale.tick();
    expect(stale.refreshLeaderboard).toHaveBeenCalledTimes(1);

    // And a board that has NEVER been computed is infinitely stale: publish it.
    const virgin = harness({ head: 44_002_000, lastBlock: 44_000_000, computedTs: null });
    await virgin.tick();
    expect(virgin.refreshLeaderboard).toHaveBeenCalledTimes(1);
  });

  it("never runs two refreshes concurrently", async () => {
    const h = harness({ head: 44_000_050, lastBlock: 44_000_000 });
    await Promise.all([h.tick(), h.tick()]);
    expect(h.refreshLeaderboard).toHaveBeenCalledTimes(1);
  });

  it("a refresh that wrote 0 rows still counts — a steady board is fresh, not empty", async () => {
    // The refresh skips rows whose figures did not move, so 0 written is the
    // normal steady state. Reading it as failure would force a full
    // aggregate on every tick while the tail is busy.
    const h = harness({ head: 44_002_000, lastBlock: 44_000_000, computedTs: null, written: 0 });
    await h.tick(); // never computed: publishes despite the lag
    await h.tick(); // just refreshed: yields to the tail
    expect(h.refreshLeaderboard).toHaveBeenCalledTimes(1);
  });

  it("board freshness survives a restart on a steady board (real Pg repository)", async () => {
    // Rows only restamp computed_ts when they change, so on a steady board
    // MAX(computed_ts) stays at the last change — a day old here. Staleness
    // read off that would force a full aggregate on every restart under
    // lag, exactly when the box is busiest. The board-level stamp is what
    // the restarted job must see.
    const board = realRepoBoard({ maxRowTs: nowSec() - 86_400 });
    await board.boot()(); // no stamp yet, rows a day old: stale, so it publishes
    expect(board.refreshes()).toBe(1);
    await board.boot()(); // restarted: the stamp says fresh, so it yields
    expect(board.refreshes()).toBe(1);
  });

  it("past the stamp's trust window the restarted job still sees the board's true age", async () => {
    // The reader stops taking the stamp on its own after 30 minutes and also
    // checks the rows. That must neither hide a stall nor invent one.
    // A stalled board (stamp two hours old, rows older still) is stale: publish.
    const stalled = realRepoBoard({ stamp: nowSec() - 7_200, maxRowTs: nowSec() - 86_400 });
    await stalled.boot()();
    expect(stalled.refreshes()).toBe(1);

    // A board a pre-stamp build refreshed a minute ago (rows newer than the
    // two-hour-old stamp) is fresh: yield to the tail.
    const oldWriter = realRepoBoard({ stamp: nowSec() - 7_200, maxRowTs: nowSec() - 60 });
    await oldWriter.boot()();
    expect(oldWriter.refreshes()).toBe(0);
  });
});
