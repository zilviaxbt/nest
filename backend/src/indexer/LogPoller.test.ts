import { describe, expect, it } from "vitest";

import type { IChainClient, LogFilter } from "../interfaces";
import type { PairService } from "../services/PairService";
import { NoopLogger } from "../test/kit";
import type { AppConfig, Log } from "../types";
import { DEX_LIVE_LAG_YIELD_BLOCKS } from "./dexLivePriority";
import { LIVE_WARMUP_BLOCKS, LogPoller, MAX_LIVE_CATCHUP_BLOCKS } from "./LogPoller";

/** Private-method seam: the live pipeline hands prefetched fetches to processRange. */
interface ProcessRangeSeam {
  processRange(
    from: number,
    to: number,
    opts?: { backfill?: boolean; prefetchedLogs?: Promise<Log[]> },
  ): Promise<void>;
}

function makeClient(getLogs: (filter: LogFilter) => Promise<Log[]>): IChainClient {
  return {
    getBlockNumber: async () => 0,
    getLogs,
    getBlockTimestamp: async () => 1_700_000_000,
    call: async () => "0x",
    getBalance: async () => 0n,
    getNetwork: async () => ({ chainId: 4663, name: "robinhood" }),
  };
}

function makePoller(client: IChainClient): ProcessRangeSeam {
  const config = {
    indexer: {
      logChunkSize: 100,
      confirmations: 2,
      pollIntervalMs: 10,
      backfillBlocks: 0,
      backfillDispatchConcurrency: 2,
      liveDispatchConcurrency: 2,
      rpcMaxConcurrency: 2,
    },
  } as AppConfig;
  const poller = new LogPoller(
    client,
    { decode: () => null }, // every log drops out before dispatch — RPC flow is under test
    { register: () => {}, dispatch: async () => {}, flush: async () => {} },
    {} as unknown as PairService, // never reached: zero decoded events short-circuits
    { get: () => undefined, set: () => {}, getNumber: () => undefined, setNumber: () => {} },
    { register: () => {}, getByTopic: () => undefined, topicsForEvents: () => ["0xdeadbeef"], size: () => 1 },
    config,
    ["Swap"],
    undefined,
    new NoopLogger(),
  );
  return poller as unknown as ProcessRangeSeam;
}

describe("LogPoller skip-ahead floor", () => {
  it("lands below the backfill yield gate so gated jobs can resume", () => {
    // The whole point of the derivation: after a skip, live lag is
    // LIVE_WARMUP_BLOCKS + CONFIRMATIONS. If that lands at or above the yield
    // gate, every waitWhileDexLiveLagHigh-gated job stays paused forever (the
    // old independent 800 vs the 500 gate — the observed 900-2100 sawtooth).
    expect(LIVE_WARMUP_BLOCKS).toBeLessThan(DEX_LIVE_LAG_YIELD_BLOCKS);
    // Headroom so the invariant survives a realistic CONFIRMATIONS setting.
    expect(DEX_LIVE_LAG_YIELD_BLOCKS - LIVE_WARMUP_BLOCKS).toBeGreaterThanOrEqual(50);
    // The skip trigger must sit above the floor it skips to, or skipping loops.
    expect(MAX_LIVE_CATCHUP_BLOCKS).toBeGreaterThan(LIVE_WARMUP_BLOCKS);
  });
});

describe("LogPoller.processRange prefetch handling", () => {
  it("consumes a prefetched getLogs result without refetching", async () => {
    let calls = 0;
    const poller = makePoller(
      makeClient(async () => {
        calls++;
        return [];
      }),
    );

    await poller.processRange(0, 99, { backfill: false, prefetchedLogs: Promise.resolve([]) });
    expect(calls).toBe(0);
  });

  it("splits with fresh fetches when the prefetched promise rejects", async () => {
    // Regression guard: the split path must NOT pass the dead prefetch down to
    // its sub-ranges — that would replay the rejection through every bisection
    // level (zero RPC issued) and fail the whole window.
    const ranges: Array<[number, number]> = [];
    const poller = makePoller(
      makeClient(async (filter) => {
        ranges.push([filter.fromBlock, filter.toBlock]);
        return [];
      }),
    );

    const dead = Promise.reject<Log[]>(new Error("query returned more than 10000 results"));
    dead.catch(() => {}); // pre-handled, exactly as the live loop issues it

    await poller.processRange(0, 9, { backfill: false, prefetchedLogs: dead });
    expect(ranges).toEqual([
      [0, 4],
      [5, 9],
    ]);
  });
});
