import { beforeEach, describe, expect, it, vi } from "vitest";

import { TraderLeaderboardJob, META_TRADER_PNL_SEEDED } from "./TraderLeaderboardJob";
import { META_DEX_LAST_BLOCK, resetLiveLagGateForTests } from "../indexer/dexLivePriority";
import type { IChainClient, ILogger, IMetaRepository, ITraderPnlRepository } from "../interfaces";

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

  const refreshLeaderboard = vi.fn(async () => 42);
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
});
