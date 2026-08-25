import { describe, expect, it } from "vitest";

import type {
  IChainClient,
  IIngestGapRepository,
  IMetaRepository,
  IngestGap,
  LogFilter,
} from "../interfaces";
import type { PairService } from "../services/PairService";
import { NoopLogger } from "../test/kit";
import type { AppConfig, Log } from "../types";
import {
  DEX_LIVE_LAG_RESUME_BLOCKS,
  DEX_LIVE_LAG_YIELD_BLOCKS,
  resetLiveLagGateForTests,
  waitWhileDexLiveLagHigh,
  META_DEX_BACKFILL_FLOOR,
  META_DEX_LAST_BLOCK,
} from "./dexLivePriority";
import { LIVE_WARMUP_BLOCKS, LogPoller, MAX_LIVE_CATCHUP_BLOCKS } from "./LogPoller";

/** Private-method seam: the live pipeline hands prefetched fetches to processRange. */
interface ProcessRangeSeam {
  processRange(
    from: number,
    to: number,
    opts?: { backfill?: boolean; prefetchedLogs?: Promise<Log[]> },
  ): Promise<void>;
}

function makeClient(
  getLogs: (filter: LogFilter) => Promise<Log[]>,
  getBlockNumber: () => Promise<number> = async () => 0,
): IChainClient {
  return {
    getBlockNumber,
    getLogs,
    getBlockTimestamp: async () => 1_700_000_000,
    call: async () => "0x",
    getBalance: async () => 0n,
    getNetwork: async () => ({ chainId: 4663, name: "robinhood" }),
  };
}

function makePoller(
  client: IChainClient,
  opts: {
    meta?: IMetaRepository;
    gaps?: IIngestGapRepository;
    /** Overrides the default null decoder (for tests that need dispatch to run). */
    decode?: (log: Log) => unknown;
    dispatcher?: { register: () => void; dispatch: (e: unknown) => Promise<void>; flush: () => Promise<void> };
    pairService?: unknown;
  } = {},
): LogPoller {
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
  return new LogPoller(
    client,
    // Default: every log drops out before dispatch — RPC flow is under test.
    { decode: (log: Log) => (opts.decode ? opts.decode(log) : null) } as never,
    opts.dispatcher ?? { register: () => {}, dispatch: async () => {}, flush: async () => {} },
    (opts.pairService ?? {}) as PairService, // never reached with the null decoder
    opts.meta ??
      {
        get: async () => undefined,
        set: async () => {},
        getNumber: async () => undefined,
        setNumber: async () => {},
      },
    // Gap ledger — only the skip-ahead tests below exercise it.
    opts.gaps ??
      {
        record: async () => {},
        list: async () => [],
        advance: async () => {},
        delete: async () => {},
        park: async () => {},
        count: async () => 0,
        summary: async () => ({
          pending: 0,
          parked: 0,
          pendingBlocks: 0,
          oldestPendingFrom: null,
        }),
      },
    { register: () => {}, getByTopic: () => undefined, topicsForEvents: () => ["0xdeadbeef"], size: () => 1 },
    config,
    ["Swap"],
    undefined,
    new NoopLogger(),
  );
}

/** Meta fake that serves reads back and appends every write to `events`. */
function recordingMeta(initial: Record<string, number>, events: string[]): IMetaRepository {
  const store = new Map(Object.entries(initial));
  return {
    get: async () => undefined,
    set: async () => {},
    getNumber: async (key) => store.get(key),
    setNumber: async (key, value) => {
      store.set(key, value);
      events.push(`meta:${key}=${value}`);
    },
  };
}

/** Gap fake that appends every record to `events` (for ordering assertions). */
function recordingGaps(
  events: string[],
  onRecord?: () => void,
): { repo: IIngestGapRepository; recorded: IngestGap[] } {
  const recorded: IngestGap[] = [];
  const repo: IIngestGapRepository = {
    record: async (gap) => {
      recorded.push(gap);
      events.push(`gap:${gap.fromBlock}-${gap.toBlock}`);
      onRecord?.();
    },
    list: async () => [...recorded],
    advance: async () => {},
    delete: async () => {},
    park: async () => {},
    count: async () => recorded.length,
    summary: async () => ({
      pending: recorded.length,
      parked: 0,
      pendingBlocks: recorded.reduce((a, g) => a + (g.toBlock - g.fromBlock + 1), 0),
      oldestPendingFrom: recorded.length
        ? Math.min(...recorded.map((g) => g.fromBlock))
        : null,
    }),
  };
  return { repo, recorded };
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
    // Hysteresis invariant: the resume line sits BELOW the post-skip warmup,
    // so a skip-ahead can never instantly wake the paused background jobs
    // whose I/O buried the tail in the first place (the 2026-08-22 thrash).
    expect(DEX_LIVE_LAG_RESUME_BLOCKS).toBeLessThan(LIVE_WARMUP_BLOCKS);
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
    ) as unknown as ProcessRangeSeam;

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
    ) as unknown as ProcessRangeSeam;

    const dead = Promise.reject<Log[]>(new Error("query returned more than 10000 results"));
    dead.catch(() => {}); // pre-handled, exactly as the live loop issues it

    await poller.processRange(0, 9, { backfill: false, prefetchedLogs: dead });
    expect(ranges).toEqual([
      [0, 4],
      [5, 9],
    ]);
  });
});

describe("LogPoller skip-ahead gap recording", () => {
  /**
   * Skip-ahead used to be lossy: rewriting the watermark to head-warmup threw
   * the skipped range away with nothing ever replaying it (the history
   * backfill only walks DOWN from its boot floor). These pin the fix — the gap
   * is persisted the moment the skip fires, and STRICTLY BEFORE the watermark
   * rewrite, so a crash between the two re-records rather than losing the
   * range silently.
   */
  it("records the skipped range before the watermark rewrite on a boot-time skip", async () => {
    const events: string[] = [];
    const head = 10_000;
    const gaps = recordingGaps(events);
    const poller = makePoller(
      makeClient(async () => [], async () => head),
      {
        // Resuming 9,899 blocks behind — far past MAX_LIVE_CATCHUP_BLOCKS.
        meta: recordingMeta({ [META_DEX_LAST_BLOCK]: 100 }, events),
        gaps: gaps.repo,
      },
    );

    await poller.start();
    await poller.stop();

    // The skip lands at head - LIVE_WARMUP_BLOCKS; the gap covers everything
    // between the resume point and the block below the new cursor.
    const skippedTo = head - LIVE_WARMUP_BLOCKS;
    expect(gaps.recorded).toHaveLength(1);
    expect(gaps.recorded[0]).toMatchObject({ fromBlock: 101, toBlock: skippedTo - 1 });

    // Crash-safety ordering: gap persisted BEFORE the watermark moved.
    const gapAt = events.indexOf(`gap:101-${skippedTo - 1}`);
    const watermarkAt = events.indexOf(`meta:${META_DEX_LAST_BLOCK}=${skippedTo - 1}`);
    expect(gapAt).toBeGreaterThanOrEqual(0);
    expect(watermarkAt).toBeGreaterThanOrEqual(0);
    expect(gapAt).toBeLessThan(watermarkAt);
  });

  it("records the skipped range before the watermark rewrite on a mid-run skip", async () => {
    const events: string[] = [];
    let recordedResolve!: () => void;
    const recordedOnce = new Promise<void>((resolve) => {
      recordedResolve = resolve;
    });
    const gaps = recordingGaps(events, recordedResolve);

    // Cold start against a 2,000 head (no boot skip), then the head "runs away"
    // to 50,000 while the live loop is mid-run — the dense-window scenario.
    let bootHeadServed = false;
    const client = makeClient(
      async () => [],
      async () => {
        if (!bootHeadServed) {
          bootHeadServed = true;
          return 2_000;
        }
        return 50_000;
      },
    );
    const poller = makePoller(client, { meta: recordingMeta({}, events), gaps: gaps.repo });

    await poller.start();
    // Boot took the cold-start path — nothing skipped, nothing recorded yet.
    expect(gaps.recorded).toHaveLength(0);

    await recordedOnce;
    await poller.stop();

    // Cold start put the cursor at 2,000 - LIVE_WARMUP_BLOCKS; the live loop
    // then saw target = 50,000 - confirmations and skipped to target - warmup + 1.
    const cursor = 2_000 - LIVE_WARMUP_BLOCKS;
    const target = 50_000 - 2;
    const skippedTo = target - LIVE_WARMUP_BLOCKS + 1;
    expect(gaps.recorded).toHaveLength(1);
    expect(gaps.recorded[0]).toMatchObject({ fromBlock: cursor, toBlock: skippedTo - 1 });

    const gapAt = events.indexOf(`gap:${cursor}-${skippedTo - 1}`);
    const watermarkAt = events.indexOf(`meta:${META_DEX_LAST_BLOCK}=${skippedTo - 1}`);
    expect(gapAt).toBeGreaterThanOrEqual(0);
    expect(watermarkAt).toBeGreaterThanOrEqual(0);
    expect(gapAt).toBeLessThan(watermarkAt);
  });
});

describe("LogPoller watermark vs flush failure", () => {
  /**
   * The dispatcher used to swallow flush errors, so a window whose batched
   * writes never landed still advanced `lastProcessedBlock` — permanent silent
   * data loss (nothing revisits blocks under the watermark). Now flush
   * propagates: the live loop's catch backs off with the cursor unmoved and
   * refetches the same window, and the watermark is only written after a fully
   * successful dispatch+flush.
   */
  it("does not advance the watermark past a window whose flush failed; the retry lands it", async () => {
    const events: string[] = [];
    let watermarkResolve!: () => void;
    const watermarkWritten = new Promise<void>((resolve) => {
      watermarkResolve = resolve;
    });
    const meta: IMetaRepository = {
      get: async () => undefined,
      set: async () => {},
      // Backfill floor already at target: keeps backfillLoop out of the test so
      // every dispatch/flush observed below belongs to the LIVE window.
      getNumber: async (key) => (key === META_DEX_BACKFILL_FLOOR ? 0 : undefined),
      setNumber: async (key, value) => {
        events.push(`meta:${key}=${value}`);
        if (key === META_DEX_LAST_BLOCK) watermarkResolve();
      },
    };
    let flushCalls = 0;
    const dispatcher = {
      register: () => {},
      dispatch: async () => {},
      flush: async () => {
        flushCalls++;
        if (flushCalls === 1) {
          events.push("flush:fail");
          throw new Error("batch insert failed");
        }
        events.push("flush:ok");
      },
    };
    const log: Log = {
      blockNumber: 5,
      index: 0,
      address: "0xpool",
      topics: ["0xdeadbeef"],
      data: "0x",
      transactionHash: "0xtx",
    } as unknown as Log;
    // Head 102, confirmations 2: one live window [0, 99] with a single Swap.
    const poller = makePoller(
      makeClient(async () => [log], async () => 102),
      {
        meta,
        decode: () => ({
          event: "Swap",
          contract: "0xpool",
          block: 5,
          txHash: "0xtx",
          logIndex: 0,
          abi: "UniswapV2Pair",
          args: {},
        }),
        dispatcher,
        pairService: { ensureMany: async () => {} },
      },
    );

    await poller.start();
    await watermarkWritten;
    await poller.stop();

    // The failed flush produced NO watermark write; the successful retry of the
    // SAME window produced exactly one, and only after flush:ok.
    const failAt = events.indexOf("flush:fail");
    const okAt = events.indexOf("flush:ok");
    const writes = events.filter((e) => e.startsWith(`meta:${META_DEX_LAST_BLOCK}=`));
    expect(failAt).toBeGreaterThanOrEqual(0);
    expect(okAt).toBeGreaterThan(failAt);
    expect(writes).toEqual([`meta:${META_DEX_LAST_BLOCK}=99`]);
    expect(events.indexOf(writes[0])).toBeGreaterThan(okAt);
  });

  /**
   * New failure mode with Postgres-backed meta: the watermark WRITE itself can
   * fail after a successful flush. The cursor must stay put so the window is
   * re-processed (the swaps PK + fresh-only rollup feed dedupe the replay) and
   * the watermark lands on the retry — a crash here causes a replay, never a
   * skip.
   */
  it("re-processes the window when the watermark write fails; the retry lands it", async () => {
    const events: string[] = [];
    let watermarkResolve!: () => void;
    const watermarkWritten = new Promise<void>((resolve) => {
      watermarkResolve = resolve;
    });
    let liveWrites = 0;
    const meta: IMetaRepository = {
      get: async () => undefined,
      set: async () => {},
      // Backfill floor already at target — same isolation as the test above.
      getNumber: async (key) => (key === META_DEX_BACKFILL_FLOOR ? 0 : undefined),
      setNumber: async (key, value) => {
        if (key !== META_DEX_LAST_BLOCK) return;
        liveWrites++;
        if (liveWrites === 1) {
          events.push("meta:fail");
          throw new Error("pg connection lost");
        }
        events.push(`meta:${key}=${value}`);
        watermarkResolve();
      },
    };
    let flushes = 0;
    const dispatcher = {
      register: () => {},
      dispatch: async () => {},
      flush: async () => {
        flushes++;
        events.push("flush:ok");
      },
    };
    const log: Log = {
      blockNumber: 5,
      index: 0,
      address: "0xpool",
      topics: ["0xdeadbeef"],
      data: "0x",
      transactionHash: "0xtx",
    } as unknown as Log;
    const poller = makePoller(
      makeClient(async () => [log], async () => 102),
      {
        meta,
        decode: () => ({
          event: "Swap",
          contract: "0xpool",
          block: 5,
          txHash: "0xtx",
          logIndex: 0,
          abi: "UniswapV2Pair",
          args: {},
        }),
        dispatcher,
        pairService: { ensureMany: async () => {} },
      },
    );

    await poller.start();
    await watermarkWritten;
    await poller.stop();

    // The window was flushed, the watermark write failed, and the SAME window
    // was flushed again before the watermark finally landed at its end block.
    const writes = events.filter((e) => e.startsWith(`meta:${META_DEX_LAST_BLOCK}=`));
    expect(writes[0]).toBe(`meta:${META_DEX_LAST_BLOCK}=99`);
    expect(flushes).toBeGreaterThanOrEqual(2);
    const failAt = events.indexOf("meta:fail");
    expect(failAt).toBeGreaterThan(events.indexOf("flush:ok"));
    expect(events.indexOf(writes[0])).toBeGreaterThan(failAt);
  });
});

describe("waitWhileDexLiveLagHigh sticky hysteresis", () => {
  const logger = { info: () => undefined, child: () => undefined } as never;
  const meta = { getNumber: async () => 1000 } as never;
  function clientOf(lags: number[]) {
    let i = 0;
    return {
      client: { getBlockNumber: async () => 1000 + lags[Math.min(i, lags.length - 1)] + 0 * i++ } as never,
      calls: () => i,
    };
  }

  it("pauses at the yield line and resumes only at the (lower) resume line", async () => {
    resetLiveLagGateForTests();
    const lags = [600, 300, 100]; // pre-fix, 300 would have resumed (≤500)
    const { client, calls } = clientOf(lags);
    const ok = await waitWhileDexLiveLagHigh(() => true, client, meta, logger, 1, "test");
    expect(ok).toBe(true);
    expect(calls()).toBe(3); // 600 pause · 300 still paused · 100 resume
  });

  it("suppression is sticky ACROSS calls — a post-skip lag under the yield line cannot wake a fresh gate call", async () => {
    resetLiveLagGateForTests();
    // Call 1: sees 600 (suppresses), then its caller stops mid-wait.
    const c1 = clientOf([600]);
    const stopped = await waitWhileDexLiveLagHigh(() => c1.calls() < 1, c1.client, meta, logger, 1, "t");
    expect(stopped).toBe(false);
    // Call 2 (a fresh per-chunk gate call): sees 440 — under the yield line,
    // the exact post-skip-ahead value. It must STAY paused until ≤ resume.
    const c2 = clientOf([440, 440, 120]);
    const ok = await waitWhileDexLiveLagHigh(() => true, c2.client, meta, logger, 1, "t");
    expect(ok).toBe(true);
    expect(c2.calls()).toBe(3); // held through both 440 readings
  });

  it("without prior suppression, mid-band lag passes (no pause on jitter)", async () => {
    resetLiveLagGateForTests();
    const { client, calls } = clientOf([300]);
    const ok = await waitWhileDexLiveLagHigh(() => true, client, meta, logger, 1, "t");
    expect(ok).toBe(true);
    expect(calls()).toBe(1);
  });
});
