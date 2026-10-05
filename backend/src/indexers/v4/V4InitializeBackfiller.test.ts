import { beforeEach, describe, expect, it, vi } from "vitest";

import { POOLS_TRADE_TOKEN_LAUNCHED_TOPIC } from "../../indexer/abis/poolsTradeLaunchpad";
import { resetLiveLagGateForTests } from "../../indexer/dexLivePriority";
import type { DecodedEvent, Log } from "../../types";
import {
  MANAGER,
  addressAt,
  fakeChain,
  fakePools,
  initializeDecoder,
  initializeLog,
  memoryMeta,
  recordingLogger,
  v4Registry,
} from "../../test/v4Fakes";
import { PoolsTradeLaunchBackfiller } from "./PoolsTradeLaunchBackfiller";
import { V4InitializeBackfiller } from "./V4InitializeBackfiller";

/**
 * The walk's checkpoint is the only record of what it has covered, so it must
 * never name a block the walk did not finish. Version 1 persisted
 * `chunkEnd + 1` after a graceful stop mid-chunk; every truncated chunk's
 * suffix was then skipped for good (8,151 pools below the completed cursor on
 * the box, 2026-10-02 audit).
 */

const CURSOR = "v4InitBackfillBlock";
const FOR = "v4InitBackfillFor";
const VERSION = "v4InitBackfillVersion";
const REWALK_TO = "v4InitBackfillRewalkTo";
const FAST = { chunkPauseMs: 0, eventPauseMs: 0, gatePollMs: 1 };

beforeEach(() => resetLiveLagGateForTests());

function completeLine(logger: ReturnType<typeof recordingLogger>) {
  return logger.lines.find((l) => l.msg === "v4 Initialize history walk complete");
}

describe("V4InitializeBackfiller checkpoint", () => {
  it("persists the first unprocessed log's block after a stop mid-chunk, never the chunk end", async () => {
    const chain = fakeChain(120_000, [initializeLog(10), initializeLog(20), initializeLog(30)]);
    const meta = memoryMeta();
    const ref: { current?: V4InitializeBackfiller } = {};
    const pools = fakePools([], () => {
      if (pools.created.length === 1) void ref.current?.stop();
    });
    const backfiller = (ref.current = new V4InitializeBackfiller(
      chain,
      initializeDecoder,
      pools.indexer,
      meta,
      v4Registry,
      [MANAGER],
      recordingLogger(),
      undefined,
      FAST,
    ));
    await backfiller.start();
    await vi.waitFor(() => expect(meta.store.get(CURSOR)).toBeDefined());
    await new Promise((r) => setTimeout(r, 20));

    expect(pools.created).toEqual([addressAt(10)]);
    // Blocks 20 and 30 were never processed — the cursor may not pass them.
    expect(meta.store.get(CURSOR)).toBe("20");
    expect(meta.store.get(FOR)).not.toBe(MANAGER);
  });

  it("resumes from that block after a restart and completes the walk", async () => {
    const chain = fakeChain(120_000, [initializeLog(10), initializeLog(20), initializeLog(30), initializeLog(110_000)]);
    const meta = memoryMeta({ [CURSOR]: "20", [VERSION]: "2" });
    const pools = fakePools([addressAt(10)]);
    const logger = recordingLogger();
    const backfiller = new V4InitializeBackfiller(
      chain,
      initializeDecoder,
      pools.indexer,
      meta,
      v4Registry,
      [MANAGER],
      logger,
      undefined,
      FAST,
    );
    await backfiller.start();
    await vi.waitFor(() => expect(completeLine(logger)).toBeDefined());

    expect(chain.getLogsCalls[0].fromBlock).toBe(20);
    expect(pools.created).toEqual([addressAt(20), addressAt(30), addressAt(110_000)]);
    expect(meta.store.get(FOR)).toBe(MANAGER);
    expect(meta.store.get(CURSOR)).toBe("120001");
  });

  it("does not spend an RPC or a write on pools that already have a row", async () => {
    const chain = fakeChain(1_000, [initializeLog(10), initializeLog(20)]);
    const meta = memoryMeta({ [VERSION]: "2" });
    const pools = fakePools([addressAt(10), addressAt(20)]);
    const logger = recordingLogger();
    const backfiller = new V4InitializeBackfiller(
      chain, initializeDecoder, pools.indexer, meta, v4Registry, [MANAGER], logger, undefined, FAST,
    );
    await backfiller.start();
    await vi.waitFor(() => expect(completeLine(logger)).toBeDefined());

    expect(pools.created).toEqual([]);
    expect(chain.timestampCalls).toBe(0);
    expect(completeLine(logger)?.meta).toMatchObject({ pools: 0, initializesSeen: 2 });
  });
});

describe("V4InitializeBackfiller version re-walk", () => {
  it("re-walks a completed version-1 walk once, genesis to its old cursor, registering only the missing pools", async () => {
    // Pools at 10 and 60,000 made it in; 20 sat in a truncated chunk suffix.
    // 150,000 is above the old cursor: the live tail / gap ledger owns it.
    const chain = fakeChain(200_000, [
      initializeLog(10),
      initializeLog(20),
      initializeLog(60_000),
      initializeLog(150_000),
    ]);
    const meta = memoryMeta({ [CURSOR]: "100000", [FOR]: MANAGER });
    const pools = fakePools([addressAt(10), addressAt(60_000)]);
    const logger = recordingLogger();
    const backfiller = new V4InitializeBackfiller(
      chain, initializeDecoder, pools.indexer, meta, v4Registry, [MANAGER], logger, undefined, FAST,
    );
    await backfiller.start();
    await vi.waitFor(() => expect(completeLine(logger)).toBeDefined());

    expect(pools.created).toEqual([addressAt(20)]);
    expect(chain.getLogsCalls[0].fromBlock).toBe(0);
    expect(Math.max(...chain.getLogsCalls.map((c) => c.toBlock))).toBe(99_999);
    expect(meta.store.get(FOR)).toBe(MANAGER);
    expect(meta.store.get(VERSION)).toBe("2");
    expect(meta.store.get(REWALK_TO)).toBe("");

    // Once only: the next boot finds the walk done at the current version.
    const calls = chain.getLogsCalls.length;
    const again = new V4InitializeBackfiller(
      chain, initializeDecoder, pools.indexer, meta, v4Registry, [MANAGER], recordingLogger(), undefined, FAST,
    );
    await again.start();
    await new Promise((r) => setTimeout(r, 20));
    expect(chain.getLogsCalls.length).toBe(calls);
  });

  it("an unfinished version-1 walk restarts from genesis and still walks to head", async () => {
    const chain = fakeChain(70_000, [initializeLog(5), initializeLog(65_000)]);
    const meta = memoryMeta({ [CURSOR]: "50000" });
    const pools = fakePools();
    const logger = recordingLogger();
    const backfiller = new V4InitializeBackfiller(
      chain, initializeDecoder, pools.indexer, meta, v4Registry, [MANAGER], logger, undefined, FAST,
    );
    await backfiller.start();
    await vi.waitFor(() => expect(completeLine(logger)).toBeDefined());

    expect(pools.created).toEqual([addressAt(5), addressAt(65_000)]);
    expect(Math.max(...chain.getLogsCalls.map((c) => c.toBlock))).toBe(70_000);
    expect(meta.store.get(REWALK_TO)).toBeUndefined();
  });

  it("a crash after the end bound was written still re-walks to that bound", async () => {
    // The upgrade died after writing the bound and clearing the marker.
    const chain = fakeChain(200_000, [initializeLog(20), initializeLog(150_000)]);
    const meta = memoryMeta({ [CURSOR]: "0", [FOR]: "", [REWALK_TO]: "99999" });
    const pools = fakePools();
    const logger = recordingLogger();
    const backfiller = new V4InitializeBackfiller(
      chain, initializeDecoder, pools.indexer, meta, v4Registry, [MANAGER], logger, undefined, FAST,
    );
    await backfiller.start();
    await vi.waitFor(() => expect(completeLine(logger)).toBeDefined());

    expect(pools.created).toEqual([addressAt(20)]);
    expect(Math.max(...chain.getLogsCalls.map((c) => c.toBlock))).toBe(99_999);
  });
});

describe("getLogsSplit single-block skips (V4InitializeBackfiller)", () => {
  it("counts every skipped block, logs at info at most once a minute, and reports them in the summary", async () => {
    const chain = fakeChain(1_000, [initializeLog(100), initializeLog(900)]);
    chain.failingBlocks = new Set([777, 888]);
    const meta = memoryMeta({ [VERSION]: "2" });
    const pools = fakePools();
    const logger = recordingLogger();
    const backfiller = new V4InitializeBackfiller(
      chain, initializeDecoder, pools.indexer, meta, v4Registry, [MANAGER], logger, undefined, FAST,
    );
    await backfiller.start();
    await vi.waitFor(() => expect(completeLine(logger)).toBeDefined());

    const skipLines = logger.lines.filter((l) => l.msg.startsWith("getLogs failed for a single block"));
    expect(skipLines).toHaveLength(1);
    expect(skipLines[0].level).toBe("info");
    expect(skipLines[0].meta).toMatchObject({ block: 777, skippedSoFar: 1 });
    expect(completeLine(logger)?.meta).toMatchObject({ skippedBlocks: 2, skippedSample: [777, 888] });
    // Every other block was still served.
    expect(pools.created).toEqual([addressAt(100), addressAt(900)]);
  });
});

describe("PoolsTradeLaunchBackfiller checkpoint", () => {
  const PT_CURSOR = "poolsTradeLaunchBackfillBlock";
  const PT_FOR = "poolsTradeLaunchBackfillFor";
  const LAUNCHPAD = "0x23f8209572b4a1c2ad88a42749e830791fb027f1";

  function launchLog(block: number): Log {
    return {
      blockNumber: block,
      index: 0,
      address: LAUNCHPAD,
      topics: [POOLS_TRADE_TOKEN_LAUNCHED_TOPIC],
      data: "0x",
      transactionHash: `0xlaunch${block}`,
      blockHash: `0xbh${block}`,
    } as unknown as Log;
  }
  const decoder = {
    decode: (log: Log): DecodedEvent =>
      ({ block: log.blockNumber, abi: "PoolsTradeLaunchpad", event: "TokenLaunched", args: {} }) as never,
  };

  it("persists the first unprocessed log's block after a stop mid-chunk", async () => {
    const chain = fakeChain(80_000, [launchLog(100), launchLog(200), launchLog(300)]);
    const meta = memoryMeta();
    const handled: number[] = [];
    const ref: { current?: PoolsTradeLaunchBackfiller } = {};
    const launchIndexer = {
      handleEvent: async (e: DecodedEvent) => {
        handled.push(e.block);
        if (handled.length === 1) void ref.current?.stop();
      },
    };
    const backfiller = (ref.current = new PoolsTradeLaunchBackfiller(
      chain,
      decoder,
      launchIndexer as never,
      meta,
      [LAUNCHPAD],
      recordingLogger(),
      undefined,
      { chunkPauseMs: 0, eventPauseMs: 0 },
    ));
    await backfiller.start();
    await vi.waitFor(() => expect(meta.store.get(PT_CURSOR)).toBeDefined());
    await new Promise((r) => setTimeout(r, 20));

    expect(handled).toEqual([100]);
    expect(meta.store.get(PT_CURSOR)).toBe("200");
    expect(meta.store.get(PT_FOR)).toBeUndefined();
  });
});
