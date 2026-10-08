import { describe, expect, it, vi } from "vitest";

import type {
  BlockSource,
  IChainClient,
  IEventDispatcher,
  IIngestGapRepository,
  ILogger,
  IMetaRepository,
  IMetrics,
  IngestGap,
  LogFilter,
} from "../interfaces";
import type { PairService } from "../services/PairService";
import { NoopLogger, RecordingLogger } from "../test/kit";
import type { AppConfig, DecodedEvent, Log } from "../types";
import {
  DEX_LIVE_LAG_RESUME_BLOCKS,
  DEX_LIVE_LAG_YIELD_BLOCKS,
  dexLiveLagGateStatus,
  resetLiveLagGateForTests,
  waitWhileDexLiveLagHigh,
  META_DEX_BACKFILL_FLOOR,
  META_DEX_LAST_BLOCK,
} from "./dexLivePriority";
import { EventDispatcher } from "./EventDispatcher";
import {
  LIVE_STALL_RELAUNCH_MS,
  LIVE_WARMUP_BLOCKS,
  LogPoller,
  MAX_LIVE_CATCHUP_BLOCKS,
} from "./LogPoller";

/** Private-method seam: the live pipeline hands prefetched fetches to processRange. */
interface ProcessRangeSeam {
  processRange(
    from: number,
    to: number,
    opts?: { backfill?: boolean; source?: BlockSource; prefetchedLogs?: Promise<Log[]> },
  ): Promise<void>;
  backfillLoop(head: number): Promise<void>;
  running: boolean;
}

/** Metrics sink that records every recordBlocksProcessed call. */
function blockMeter(): { metrics: IMetrics; calls: Array<[number, BlockSource]> } {
  const calls: Array<[number, BlockSource]> = [];
  return {
    calls,
    metrics: {
      recordRpc: () => {},
      recordRpcRateLimit: () => {},
      recordApiRequest: () => {},
      recordBlocksProcessed: (count, source) => {
        calls.push([count, source]);
      },
    },
  };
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
    dispatcher?:
      | IEventDispatcher
      | { register: () => void; dispatch: (e: unknown) => Promise<void>; flush: () => Promise<void> };
    pairService?: unknown;
    metrics?: IMetrics;
    indexer?: Record<string, number>;
    logger?: ILogger;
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
      ...opts.indexer,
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
        listAll: async () => [],
        advance: async () => {},
        delete: async () => {},
        park: async () => {},
        count: async () => 0,
        summary: async () => ({
          pending: 0,
          parked: 0,
          pendingBlocks: 0,
          parkedBlocks: 0,
          oldestPendingFrom: null,
          newestPendingTo: null,
          drainableBlocks: 0,
          blockedBlocks: 0,
        }),
      },
    { register: () => {}, getByTopic: () => undefined, topicsForEvents: () => ["0xdeadbeef"], size: () => 1 },
    config,
    ["Swap"],
    opts.metrics,
    opts.logger ?? new NoopLogger(),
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
    listAll: async () => recorded.map((g) => ({ ...g, status: "pending" as const })),
    advance: async () => {},
    delete: async () => {},
    park: async () => {},
    count: async () => recorded.length,
    summary: async () => {
      const pendingBlocks = recorded.reduce((a, g) => a + (g.toBlock - g.fromBlock + 1), 0);
      return {
        pending: recorded.length,
        parked: 0,
        pendingBlocks,
        parkedBlocks: 0,
        oldestPendingFrom: recorded.length ? Math.min(...recorded.map((g) => g.fromBlock)) : null,
        newestPendingTo: recorded.length ? Math.max(...recorded.map((g) => g.toBlock)) : null,
        drainableBlocks: pendingBlocks,
        blockedBlocks: 0,
      };
    },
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

describe("LogPoller block meter source", () => {
  /**
   * Live tail, gap replay and the backward history loop all run through one
   * processRange; the meter must say which one committed, or replay masks a
   * sleeping live tail (2026-09-30: 250 blk/min of replay read as "live").
   */
  it("meters a live window as live", async () => {
    const meter = blockMeter();
    const poller = makePoller(makeClient(async () => []), { metrics: meter.metrics }) as unknown as ProcessRangeSeam;
    await poller.processRange(0, 99, { backfill: false });
    expect(meter.calls).toEqual([[100, "live"]]);
  });

  it("meters GapReplayer's ingestRange as replay", async () => {
    const meter = blockMeter();
    const poller = makePoller(makeClient(async () => []), { metrics: meter.metrics });
    await poller.ingestRange(1_000, 1_249);
    expect(meter.calls).toEqual([[250, "replay"]]);
  });

  it("meters the backward history loop as history, not replay", async () => {
    const meter = blockMeter();
    const poller = makePoller(makeClient(async () => []), {
      metrics: meter.metrics,
      indexer: { backfillBlocks: 150, gapReplayChunkSize: 100 },
    }) as unknown as ProcessRangeSeam;
    poller.running = true;
    await poller.backfillLoop(1_000);
    expect(meter.calls).toEqual([
      [100, "history"],
      [51, "history"],
    ]);
  });

  it("keeps the source through the getLogs split path", async () => {
    const meter = blockMeter();
    let first = true;
    const poller = makePoller(
      makeClient(async () => {
        if (first) {
          first = false;
          throw new Error("query returned more than 10000 results");
        }
        return [];
      }),
      { metrics: meter.metrics },
    ) as unknown as ProcessRangeSeam;
    await poller.processRange(0, 9, { backfill: true, source: "history" });
    expect(meter.calls).toEqual([
      [5, "history"],
      [5, "history"],
    ]);
  });

  it("meters a window with decoded events after the flush, with its source", async () => {
    const meter = blockMeter();
    const order: string[] = [];
    const log = {
      blockNumber: 5,
      index: 0,
      address: "0xpool",
      topics: ["0xdeadbeef"],
      data: "0x",
      transactionHash: "0xtx",
    } as unknown as Log;
    const poller = makePoller(makeClient(async () => [log]), {
      metrics: {
        ...meter.metrics,
        recordBlocksProcessed: (count, source) => {
          order.push("meter");
          meter.calls.push([count, source]);
        },
      },
      decode: () => ({
        event: "Swap",
        contract: "0xpool",
        block: 5,
        txHash: "0xtx",
        logIndex: 0,
        abi: "UniswapV2Pair",
        args: {},
      }),
      dispatcher: {
        register: () => {},
        dispatch: async () => {},
        flush: async () => {
          order.push("flush");
        },
      },
      pairService: { ensureMany: async () => {} },
    }) as unknown as ProcessRangeSeam;
    await poller.processRange(0, 9, { backfill: true });
    expect(meter.calls).toEqual([[10, "replay"]]);
    expect(order).toEqual(["flush", "meter"]);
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

describe("LogPoller live-loop watchdog", () => {
  /** Private seam for driving the watchdog without waiting out real minutes. */
  interface WatchdogSeam {
    lastLiveBeatMs: number;
    checkLiveHeartbeat(): void;
  }

  /**
   * The 2026-09-20 freeze: the box's hypervisor reboot killed every pooled PG
   * connection at once and the live loop's in-flight await parked forever —
   * two hours of zero ingestion inside a process whose other lifecycles ran
   * normally. The watchdog must notice the silent heartbeat, relaunch from the
   * persisted watermark, and the abandoned loop — if its stuck promise ever
   * settles — must exit at the generation guard without touching the
   * watermark.
   */
  it("relaunches a parked live loop from the watermark; a late-waking abandoned loop cannot write", async () => {
    const writes: number[] = [];
    let last = 100;
    let resolve200!: () => void;
    const wrote200 = new Promise<void>((r) => (resolve200 = r));
    let resolve300!: () => void;
    const wrote300 = new Promise<void>((r) => (resolve300 = r));
    const meta: IMetaRepository = {
      get: async () => undefined,
      set: async () => {},
      // Backfill floor at target keeps backfillLoop out of the test.
      getNumber: async (key) => (key === META_DEX_BACKFILL_FLOOR ? 0 : last),
      setNumber: async (key, value) => {
        if (key !== META_DEX_LAST_BLOCK) return;
        last = value;
        writes.push(value);
        if (value === 200) resolve200();
        if (value === 300) resolve300();
      },
    };

    // Head 302, watermark 100: the loop prefetches [201, 300] (call 1) before
    // processing [101, 200] (call 2). Parking call 1 parks the SECOND window
    // mid-await — after one successful watermark write, exactly the prod shape.
    let parkedResolve!: (logs: Log[]) => void;
    let calls = 0;
    const client = makeClient(
      (filter) => {
        calls++;
        void filter;
        if (calls === 1) return new Promise<Log[]>((r) => (parkedResolve = r));
        return Promise.resolve([]);
      },
      async () => 302,
    );

    const poller = makePoller(client, { meta });
    await poller.start();
    await wrote200; // window [101, 200] landed; the loop is now parked on [201, 300]

    // Drive the watchdog as if LIVE_STALL_RELAUNCH_MS of silence had passed.
    const seam = poller as unknown as WatchdogSeam;
    seam.lastLiveBeatMs = Date.now() - LIVE_STALL_RELAUNCH_MS - 1;
    seam.checkLiveHeartbeat();

    // The relaunched loop resumes at 201 and lands the stalled window.
    await wrote300;

    // The parked promise finally settles: the abandoned loop wakes, hits the
    // generation guard, and exits WITHOUT writing its own watermark.
    parkedResolve([]);
    for (let i = 0; i < 10; i++) await new Promise<void>((r) => setImmediate(r));

    expect(writes).toEqual([200, 300]);
    await poller.stop();
  });
});

describe("LogPoller startup resilience", () => {
  /**
   * The resume watermark is Postgres-backed, and only the head fetch used to
   * sit inside beginIngestion's defer-and-retry guard. Booting into a DB that
   * was still coming up (the box reboot) threw on the bare read and killed
   * ingestion for the LIFE of the process while every other lifecycle ran on.
   */
  it("defers ingestion when the watermark read fails at boot, then retries into a working start", async () => {
    vi.useFakeTimers();
    try {
      let watermarkReads = 0;
      let started = false;
      const meta: IMetaRepository = {
        get: async () => undefined,
        set: async () => {},
        getNumber: async (key) => {
          if (key === META_DEX_LAST_BLOCK) {
            watermarkReads++;
            if (watermarkReads === 1) throw new Error("connect ECONNREFUSED 10.203.77.3:5432");
            return 100;
          }
          return 0; // backfill floor at target
        },
        setNumber: async () => {
          started = true;
        },
      };
      const poller = makePoller(makeClient(async () => [], async () => 302), { meta });

      await poller.start(); // must survive the throw and arm a retry
      expect(watermarkReads).toBe(1);
      expect(started).toBe(false);

      await vi.advanceTimersByTimeAsync(5_000); // first retry window
      await vi.advanceTimersByTimeAsync(1_000); // 750ms live warmup + first window
      expect(watermarkReads).toBe(2);
      expect(started).toBe(true);
      await poller.stop();
    } finally {
      vi.useRealTimers();
    }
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
    const lags = [600, 400, 100]; // 400 sits in the hysteresis band (350..500]
    const { client, calls } = clientOf(lags);
    const ok = await waitWhileDexLiveLagHigh(() => true, client, meta, logger, 1, "test");
    expect(ok).toBe(true);
    expect(calls()).toBe(3); // 600 pause · 400 still paused · 100 resume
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

  it("a stop that lands during the probe ends the wait, even on a lag that would let the caller through", async () => {
    // The probe is a dex_meta read and then a head read. A stop() landing in
    // it used to meet a passing lag and return true, so the caller started
    // one more chunk, batch or window during the shutdown drain.
    resetLiveLagGateForTests();
    let running = true;
    const stopsMidRead = {
      getBlockNumber: async () => {
        running = false;
        return 1000 + 100;
      },
    } as never;
    expect(await waitWhileDexLiveLagHigh(() => running, stopsMidRead, meta, logger, 1, "t")).toBe(false);
    // The reading still feeds the gate every other job shares.
    expect(dexLiveLagGateStatus()).toMatchObject({ suppressed: false, lastLag: 100 });

    // Same with no watermark yet, where the probe is the meta read alone.
    running = true;
    const noWatermark = {
      getNumber: async () => {
        running = false;
        return undefined;
      },
    } as never;
    expect(await waitWhileDexLiveLagHigh(() => running, stopsMidRead, noWatermark, logger, 1, "t")).toBe(false);
  });
});

describe("dexLiveLagGateStatus", () => {
  const logger = { info: () => undefined, child: () => undefined } as never;
  const meta = { getNumber: async () => 1000 } as never;

  it("is empty before any gate call", () => {
    resetLiveLagGateForTests();
    expect(dexLiveLagGateStatus()).toEqual({ suppressed: false, lastLag: null, at: null });
  });

  it("reports the sticky hold and the lag that set it while a caller is held", async () => {
    resetLiveLagGateForTests();
    const before = Date.now();
    let polls = 0;
    const client = { getBlockNumber: async () => 1000 + 900 } as never;
    expect(await waitWhileDexLiveLagHigh(() => ++polls <= 2, client, meta, logger, 1, "t")).toBe(false);
    const s = dexLiveLagGateStatus();
    expect(s.suppressed).toBe(true);
    expect(s.lastLag).toBe(900);
    expect(s.at).not.toBeNull();
    expect(s.at!).toBeGreaterThanOrEqual(before);
  });

  it("clears the hold once a call reaches the resume line", async () => {
    resetLiveLagGateForTests();
    const lags = [600, DEX_LIVE_LAG_RESUME_BLOCKS];
    let i = 0;
    const client = { getBlockNumber: async () => 1000 + lags[Math.min(i++, lags.length - 1)] } as never;
    expect(await waitWhileDexLiveLagHigh(() => true, client, meta, logger, 1, "t")).toBe(true);
    expect(dexLiveLagGateStatus()).toMatchObject({ suppressed: false, lastLag: DEX_LIVE_LAG_RESUME_BLOCKS });
  });

  it("records a missing watermark as no measured lag", async () => {
    resetLiveLagGateForTests();
    const noWatermark = { getNumber: async () => undefined } as never;
    const client = { getBlockNumber: async () => 5_000 } as never;
    expect(await waitWhileDexLiveLagHigh(() => true, client, noWatermark, logger, 1, "t")).toBe(true);
    const s = dexLiveLagGateStatus();
    expect(s).toMatchObject({ suppressed: false, lastLag: null });
    expect(s.at).not.toBeNull();
  });
});

describe("LogPoller shutdown", () => {
  /**
   * 2026-10-07 22:30Z: stop() returned at once, the pools closed under the
   * live window still dispatching, and the exiting node-VM indexer logged
   * "Handler threw while processing event ... SwapIndexer" and "Live poll
   * cycle failed" at ERROR on every restart. stop() now waits for the window
   * in flight. And when one is cut off anyway (it outlived the drain budget),
   * its watermark never moves: the next boot resumes at that window.
   */
  const POOL_CLOSED = "Cannot use a pool after calling end on the pool";
  const log = {
    blockNumber: 5,
    index: 0,
    address: "0xpool",
    topics: ["0xdeadbeef"],
    data: "0x",
    transactionHash: "0xtx",
  } as unknown as Log;
  const swap = {
    event: "Swap",
    contract: "0xpool",
    block: 5,
    txHash: "0xtx",
    logIndex: 0,
    abi: "UniswapV2Pair",
    args: {},
  } as unknown as DecodedEvent;

  function gate(): { promise: Promise<void>; open: () => void } {
    let open!: () => void;
    const promise = new Promise<void>((resolve) => (open = resolve));
    return { promise, open };
  }

  /** Meta whose writes fail like a closed pg pool once `pool.closed` is set. */
  function closableMeta(pool: { closed: boolean }, events: string[]): IMetaRepository {
    return {
      get: async () => undefined,
      set: async () => {},
      // Backfill floor at target keeps backfillLoop out: every write is the live window's.
      getNumber: async (key) => (key === META_DEX_BACKFILL_FLOOR ? 0 : undefined),
      setNumber: async (key, value) => {
        if (pool.closed) throw new Error(POOL_CLOSED);
        events.push(`meta:${key}=${value}`);
      },
    };
  }

  it("stop() waits for the window in flight: it is flushed and its watermark lands before stop resolves", async () => {
    const events: string[] = [];
    const logger = new RecordingLogger();
    const entered = gate();
    const release = gate();
    const poller = makePoller(makeClient(async () => [log], async () => 102), {
      meta: closableMeta({ closed: false }, events),
      decode: () => swap,
      dispatcher: {
        register: () => {},
        dispatch: async () => {
          entered.open();
          await release.promise;
          events.push("dispatch");
        },
        flush: async () => {
          events.push("flush");
        },
      },
      pairService: { ensureMany: async () => {} },
      logger,
    });

    await poller.start();
    await entered.promise; // window [0, 99] is mid-dispatch
    const stopping = poller.stop().then(() => events.push("stopped"));
    for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
    expect(events).toEqual([]); // still waiting on the window

    release.open();
    await stopping;
    expect(events).toEqual(["dispatch", "flush", `meta:${META_DEX_LAST_BLOCK}=99`, "stopped"]);
    expect(logger.at("error")).toEqual([]);
    expect(logger.at("warn")).toEqual([]);
  });

  it("a dispatch cut off by shutdown leaves the watermark where it was and logs no error", async () => {
    const events: string[] = [];
    const logger = new RecordingLogger();
    const pool = { closed: false };
    const entered = gate();
    const release = gate();
    // The real dispatcher, with the handler the live evidence names.
    const dispatcher = new EventDispatcher(logger);
    dispatcher.register({
      name: "SwapIndexer",
      events: ["Swap"],
      handleEvent: async () => {
        entered.open();
        await release.promise;
        if (pool.closed) throw new Error(POOL_CLOSED);
      },
    });
    const poller = makePoller(makeClient(async () => [log], async () => 102), {
      meta: closableMeta(pool, events),
      decode: () => swap,
      dispatcher,
      pairService: { ensureMany: async () => {} },
      logger,
    });

    await poller.start();
    await entered.promise;
    const stopping = poller.stop();
    // The drain budget ran out and the pools closed with the window still dispatching.
    pool.closed = true;
    release.open();
    await stopping;

    expect(events.filter((e) => e.startsWith(`meta:${META_DEX_LAST_BLOCK}=`))).toEqual([]);
    expect(logger.at("error")).toEqual([]);
    expect(logger.at("info").filter((l) => l.message === "Live poll cycle failed; backing off")).toEqual([
      expect.objectContaining({ meta: expect.objectContaining({ stopping: true }) }),
    ]);
    expect(logger.at("debug").some((l) => l.message === "Handler threw while processing event")).toBe(true);
  });

  it("a live loop sleeping at the tip exits as soon as stop() is called", async () => {
    // Head 2, confirmations 2: target 0, so the loop lands window [0, 0] and
    // then sleeps a (one-minute) poll interval at the tip.
    const events: string[] = [];
    const poller = makePoller(makeClient(async () => [], async () => 2), {
      meta: closableMeta({ closed: false }, events),
      indexer: { pollIntervalMs: 60_000 },
    });
    await poller.start();
    // Past the 750 ms warmup: the window has landed and the loop sleeps.
    await new Promise((r) => setTimeout(r, 900));
    expect(events).toEqual([`meta:${META_DEX_LAST_BLOCK}=0`]);
    const stopStarted = Date.now();
    await poller.stop();
    expect(Date.now() - stopStarted).toBeLessThan(1_000);
  });
});
